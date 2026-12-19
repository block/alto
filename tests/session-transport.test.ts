import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ClientHostService,
  ClientHostSnapshot,
} from '../src/client/plugin-api.js'
import type {
  HarnessEvent,
  HarnessSnapshot,
  JsonValue,
  ModelOption,
  SkillOption,
  ThreadSummary,
  ThreadView,
} from '../src/shared/protocol.js'
import { SessionResources, SessionService } from '../program/plugins/session.client.js'
import { AgentSessionService } from '../program/plugins/agent-session.client.js'
import { agentChatStateKey } from '../program/plugins/agent-chats-api.js'
import { applyJsonPatch, type JsonPatch } from '../src/shared/json-patch.js'

function harness(activeThreadIds: string[] = [], status: HarnessSnapshot['codex']['status'] = 'starting'): HarnessSnapshot {
  return {
    codex: { status, models: [], activeThreadIds, threadStates: {}, threadSettings: {} },
    program: { revision: 0, profileText: '', plugins: [], files: [], tools: [], proposals: [] },
    projects: { revision: 0, projects: [] },
    ui: { regions: [], surfaces: [], contributions: [] },
    extensions: { 'session.workspace': '/tmp/alto-scratch' },
    pendingRequests: [],
    server: { port: 4317, host: '127.0.0.1', projectRoot: '/tmp/project' },
  }
}

function summary(id = 'thread-a'): ThreadSummary {
  return {
    id,
    title: id,
    preview: id,
    cwd: '/tmp/project',
    createdAt: 1,
    updatedAt: 2,
  }
}

function view(messages: ThreadView['messages'], id = 'thread-a'): ThreadView {
  return { summary: summary(id), messages }
}

class ControllableHost implements ClientHostService {
  programActivated(_revision: number): void {}
  private state: ClientHostSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly eventListeners = new Set<(event: HarnessEvent) => void>()
  readonly command = vi.fn()
  readonly call = vi.fn()

  constructor(snapshot: HarnessSnapshot = harness()) {
    this.state = {
      revision: 0,
      connectionEpoch: 1,
      connection: 'online',
      connected: true,
      snapshot,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = (): ClientHostSnapshot => this.state
  journal = (): readonly HarnessEvent[] => []

  onEvent = (listener: (event: HarnessEvent) => void): (() => void) => {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  emit(event: HarnessEvent): void {
    for (const listener of this.eventListeners) listener(event)
  }

  reconnect(snapshot: HarnessSnapshot): void {
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      connectionEpoch: this.state.connectionEpoch + 1,
      snapshot,
    }
    for (const listener of this.listeners) listener()
    this.emit({ type: 'snapshot', payload: snapshot })
  }

  patchExtension(name: string, patch: JsonPatch): void {
    const snapshot = this.state.snapshot!
    this.state = { ...this.state, revision: this.state.revision + 1, snapshot: {
      ...snapshot, extensions: { ...snapshot.extensions, [name]: applyJsonPatch(snapshot.extensions[name], patch) },
    } }
    for (const listener of this.listeners) listener()
    this.emit({ type: 'extensions.updated', payload: {}, patches: { [name]: patch }, partial: true })
  }

  patchCodex(change: Partial<HarnessSnapshot['codex']>): void {
    const snapshot = this.state.snapshot!
    const codex = { ...snapshot.codex, ...change }
    this.state = { ...this.state, revision: this.state.revision + 1, snapshot: { ...snapshot, codex } }
    for (const listener of this.listeners) listener()
    this.emit({ type: 'codex.status', payload: codex })
  }
}

describe('session transport projection', () => {
  it('keeps the injected model catalog stable across host and transcript updates and refreshes changed source catalogs', async () => {
    const snapshot = harness([], 'ready')
    const source: ModelOption[] = [{ id: 'native', displayName: 'Native model', isDefault: true }]
    snapshot.codex.models = source
    snapshot.extensions.monitor = { revision: 0 }
    const host = new ControllableHost(snapshot)
    host.command.mockResolvedValue(view([]))
    const first = new SessionService(host, { restoreActiveThread: false })
    const second = new SessionService(host, { restoreActiveThread: false })
    try {
      await first.openThread(summary())
      const models = first.snapshot().harness!.codex.models
      expect(models.map((model) => model.id)).toEqual(['gpt-6-astra', 'native'])
      expect(source).toHaveLength(1)
      expect(second.snapshot().harness!.codex.models).toBe(models)
      for (let index = 0; index < 20; index++) {
        host.patchExtension('monitor', { o: { revision: { r: index + 1 } } })
        host.emit({ type: 'codex.notification', payload: { method: 'item/agentMessage/delta',
          params: { threadId: 'thread-a', itemId: 'answer', delta: 'chunk ' } } })
        expect(first.snapshot().harness!.codex.models).toBe(models)
        expect(second.snapshot().harness!.codex.models).toBe(models)
      }
      expect(first.snapshot().activities.at(-1)?.content).toBe('chunk '.repeat(20))

      const changed = [{ ...source[0]!, displayName: 'Renamed native model' }, { id: 'new', displayName: 'New model' }]
      host.patchCodex({ models: changed })
      const next = first.snapshot().harness!.codex.models
      expect(next).not.toBe(models)
      expect(next.map((model) => model.displayName)).toEqual(['GPT-6 Astra', 'Renamed native model', 'New model'])
      expect(second.snapshot().harness!.codex.models).toBe(next)

      const upstream = [{ id: 'gpt-6-astra', displayName: 'Upstream Astra' }, ...changed]
      host.patchCodex({ models: upstream })
      expect(first.snapshot().harness!.codex.models).toBe(upstream)
      expect(first.snapshot().harness!.codex.models.filter((model) => model.id === 'gpt-6-astra')).toHaveLength(1)
    } finally { first.dispose(); second.dispose() }
  })

  it('retains routed model catalogs while unrelated inputs change and updates missing selections, providers, and models', async () => {
    const snapshot = harness([], 'ready')
    snapshot.codex.models = [
      { id: 'gpt-6-astra', displayName: 'Astra' },
      { id: 'native', displayName: 'Native model', isDefault: true },
      { id: 'native-second', displayName: 'Second native model' },
      { id: 'explicit-openai', displayName: 'Explicit OpenAI', modelProvider: 'openai' },
      { id: 'external', displayName: 'External model', modelProvider: 'external' },
    ]
    snapshot.extensions.monitor = { revision: 0 }
    const host = new ControllableHost(snapshot)
    host.command.mockImplementation((type: string, payload: { threadId?: string }) => Promise.resolve(type === 'thread.open'
      ? { summary: { ...summary(payload.threadId), ...(payload.threadId === 'external-thread' ? { modelProvider: 'external' } : {}) }, messages: [] }
      : []))
    const native = new SessionService(host, { restoreActiveThread: false })
    const session = new AgentSessionService(native, host)
    try {
      await session.openThread(summary())
      const models = session.snapshot().models
      expect(models?.map((model) => model.id)).toEqual(['gpt-6-astra', 'native', 'native-second', 'explicit-openai'])
      for (let index = 0; index < 20; index++) {
        host.patchExtension('monitor', { o: { revision: { r: index + 1 } } })
        host.emit({ type: 'codex.notification', payload: { method: 'item/agentMessage/delta',
          params: { threadId: 'thread-a', itemId: 'answer', delta: 'chunk ' } } })
        await vi.advanceTimersByTimeAsync(16)
        expect(session.snapshot().models).toBe(models)
      }
      expect(session.snapshot().activities.at(-1)?.content).toBe('chunk '.repeat(20))
      session.setModel('native-second')
      expect(session.snapshot().session.model).toBe('native-second')
      expect(session.snapshot().models).toBe(models)

      session.setModel('saved-model')
      const missing = session.snapshot().models
      expect(missing).not.toBe(models)
      expect(missing?.at(-1)).toEqual({ id: 'saved-model', displayName: 'saved-model', modelProvider: 'openai' })
      host.patchExtension('monitor', { o: { revision: { r: 21 } } })
      expect(session.snapshot().models).toBe(missing)
      session.setModel('different-saved-model')
      expect(session.snapshot().models?.at(-1)?.id).toBe('different-saved-model')
      expect(session.snapshot().models).not.toBe(missing)
      session.setModel('native')
      expect(session.snapshot().models).toBe(models)

      await session.openThread({ ...summary('external-thread'), modelProvider: 'external' })
      const external = session.snapshot().models
      expect(external?.map((model) => model.id)).toEqual(['external'])
      host.patchExtension('monitor', { o: { revision: { r: 22 } } })
      expect(session.snapshot().models).toBe(external)

      // Unqualified models follow the native provider, even when the selected
      // conversation has an explicit provider that has not changed.
      host.patchCodex({ defaults: { permissionMode: 'ask', modelProvider: 'external' } })
      expect(session.snapshot().models).not.toBe(external)
      expect(session.snapshot().models?.map((model) => model.id)).toEqual(['gpt-6-astra', 'native', 'native-second', 'external'])
      const changed = snapshot.codex.models.map((model) => model.id === 'external' ? { ...model, displayName: 'Renamed external model' } : model)
      host.patchCodex({ models: changed })
      expect(session.snapshot().models?.find((model) => model.id === 'external')?.displayName).toBe('Renamed external model')
      session.newThread()
      expect(session.snapshot().models).toBe(changed)
    } finally { session.dispose(); native.dispose() }
  })

  it('keeps unavailable ACP skills stable while preserving real local skill and provider changes', async () => {
    const snapshot = harness([], 'ready')
    const localThread = { ...summary('acp-11111111-1111-1111-1111-111111111111'), providerId: 'pi', providerSessionId: 'local-session' }
    const remoteThread = { ...localThread, id: 'acp-22222222-2222-2222-2222-222222222222', providerId: 'cloud', providerSessionId: 'remote-session' }
    const providers = [{ id: 'pi', label: 'Pi', capabilities: {} }, { id: 'cloud', label: 'Claude', remoteLocation: 'Remote', capabilities: {} }]
    snapshot.extensions['agent-chats'] = { providers, threads: [localThread, remoteThread] } as unknown as JsonValue
    snapshot.extensions.monitor = { revision: 0 }
    for (const thread of [localThread, remoteThread]) snapshot.extensions[agentChatStateKey(thread.id)] = {
      summary: thread, permissionMode: 'ask', turn: 'idle', requests: [], activities: [],
    } as unknown as JsonValue
    const host = new ControllableHost(snapshot)
    let skills: SkillOption[] = [{ name: 'first', path: '/first', description: 'First skill', scope: 'repo' }]
    host.command.mockImplementation((type: string) => Promise.resolve(type === 'skill.list' ? skills : []))
    host.call.mockImplementation(async (_method: string, payload: { id: string }) => ({
      summary: payload.id === remoteThread.id ? remoteThread : localThread, permissionMode: 'ask',
    }))
    const native = new SessionService(host, { restoreActiveThread: false, initialWorkspace: '/tmp/project' })
    const session = new AgentSessionService(native, host)
    try {
      await vi.advanceTimersByTimeAsync(80)
      expect(native.snapshot().skills).toBe(skills)
      await session.openThread(remoteThread)
      const unavailable = session.snapshot().skills
      expect(unavailable).toEqual([])
      for (let index = 0; index < 20; index++) {
        host.patchExtension('monitor', { o: { revision: { r: index + 1 } } })
        host.patchExtension(agentChatStateKey(remoteThread.id), { o: { activities: { r: [
          { id: 'answer', kind: 'agent', title: 'Assistant', content: `Reply ${index}`, timestamp: '' },
        ] } } })
        expect(session.snapshot().skills).toBe(unavailable)
      }
      expect(session.snapshot().activities.at(-1)?.content).toBe('Reply 19')

      skills = [{ name: 'second', path: '/second', description: 'Second skill', scope: 'repo' }]
      host.emit({ type: 'codex.notification', payload: { method: 'skills/changed' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(native.snapshot().skills).toBe(skills)
      expect(session.snapshot().skills).toBe(unavailable)
      await session.openThread(localThread)
      expect(session.snapshot().skills).toBe(skills)

      const remoteProviders = [{ ...providers[0]!, remoteLocation: 'Remote' }, providers[1]!]
      host.patchExtension('agent-chats', { o: { providers: { r: remoteProviders } } })
      expect(session.snapshot().skills).toBe(unavailable)
      host.patchExtension('agent-chats', { o: { providers: { r: providers } } })
      expect(session.snapshot().skills).toBe(skills)
    } finally { session.dispose(); native.dispose() }
  })

  it('reuses ACP projections through real native-session delivery and immutable extension patches', async () => {
    const id = 'acp-11111111-1111-1111-1111-111111111111'
    const thread = { ...summary(id), providerId: 'pi', providerSessionId: 'pi-session' }
    const snapshot = harness([], 'ready')
    snapshot.projects.projects = [{ id: 'project', name: 'Project', primaryRoot: '/tmp/project', roots: ['/tmp/project'] }]
    const catalog = { providers: [{ id: 'pi', label: 'Pi', capabilities: {} }], threads: [thread] }
    snapshot.extensions['agent-chats'] = catalog as unknown as JsonValue
    snapshot.extensions[agentChatStateKey(id)] = { summary: thread, permissionMode: 'ask', turn: 'running', requests: [],
      activities: [{ id: 'answer', kind: 'agent', title: 'Assistant', content: 'First', status: 'streaming', timestamp: '' }] } as unknown as JsonValue
    const host = new ControllableHost(snapshot)
    host.call.mockResolvedValue({ summary: thread, permissionMode: 'ask' })
    const native = new SessionService(host, { restoreActiveThread: false })
    const session = new AgentSessionService(native, host)
    const secondNative = new SessionService(host, { restoreActiveThread: false })
    const second = new AgentSessionService(secondNative, host)
    try {
      await session.openThread(thread)
      await second.openThread(thread)
      const original = session.snapshot()
      expect(original.threads[0]).toMatchObject({ projectId: 'project' })
      expect(second.snapshot().threads[0]).toBe(original.threads[0])
      const changed = vi.fn()
      session.subscribe(changed)
      host.patchExtension('agent-chats', { o: { historyErrors: { r: ['History service unavailable'] } } })
      const nextCatalog = host.snapshot().snapshot!.extensions['agent-chats'] as unknown as typeof catalog
      expect(nextCatalog).not.toBe(catalog)
      expect(nextCatalog.providers).toBe(catalog.providers)
      expect(nextCatalog.threads).toBe(catalog.threads)
      expect(session.snapshot().history).toBe(original.history)
      expect(session.snapshot().threads).toBe(original.threads)
      expect(session.snapshot().activities).toBe(original.activities)
      expect(changed).toHaveBeenCalledOnce()

      host.patchExtension(agentChatStateKey(id), { o: { activities: { a: 1, i: [[0, { o: { content: { s: ', final' } } }]] } } })
      expect(session.snapshot().activities.at(-1)?.content).toBe('First, final')
      expect(original.activities.at(-1)?.content).toBe('First')
      expect(session.snapshot().history).toBe(original.history)
      expect(changed).toHaveBeenCalledTimes(2)
      host.patchExtension('agent-chats', { o: { threads: { a: 1, i: [[0, { o: { title: { r: 'Renamed' }, updatedAt: { r: 4 } } }]] } } })
      expect(session.snapshot().threads).not.toBe(original.threads)
      expect(session.snapshot().threads[0]).toMatchObject({ id, title: 'Renamed', updatedAt: 4 })
      expect(second.snapshot().threads[0]).toBe(session.snapshot().threads[0])
      expect(changed).toHaveBeenCalledTimes(3)
      const current = host.snapshot().snapshot!
      host.reconnect({ ...current, projects: { revision: 1, projects: [{ id: 'moved', name: 'Moved', primaryRoot: '/tmp/project', roots: ['/tmp/project'] }] } })
      expect(session.snapshot().threads[0]?.projectId).toBe('moved')
      expect(second.snapshot().threads[0]).toBe(session.snapshot().threads[0])
      expect(original.threads[0]?.projectId).toBe('project')
      expect(host.call.mock.calls).toEqual([['agent-chats.open', { id }], ['agent-chats.open', { id }]])
    } finally { session.dispose(); native.dispose(); second.dispose(); secondNative.dispose() }
  })

  it('leaves Codex stopped until its models or a Codex message are requested', async () => {
    const snapshot = harness([], 'stopped')
    snapshot.extensions['agent-chats'] = { providers: [{ id: 'claude', agentId: 'claude', label: 'Claude', capabilities: {} }], threads: [] }
    const host = new ControllableHost(snapshot)
    const native = new SessionService(host, { restoreActiveThread: false })
    const session = new AgentSessionService(native, host)
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(session.snapshot().harness?.codex.models).toEqual([])
      expect(session.snapshot().projectScope).toBe('unscoped')
      expect(host.call).not.toHaveBeenCalled()
      expect(host.command).not.toHaveBeenCalled()
      session.setProvider('claude')
      await session.loadModels()
      expect(host.call).not.toHaveBeenCalled()

      session.setProvider('codex')
      await session.loadModels()
      expect(host.call).toHaveBeenCalledExactlyOnceWith('session.codex.start', {})
      host.command.mockImplementation(async (type: string) => {
        if (type === 'thread.new') return { thread: { id: 'new-codex-chat' } }
        if (type === 'chat.send') return { threadId: 'new-codex-chat' }
        return []
      })
      await session.send({ text: 'Hello', images: [], attachments: [], skills: [] })
      expect(host.command).toHaveBeenCalledWith('thread.new', expect.objectContaining({ workspace: '/tmp/alto-scratch' }))
      expect(host.command).toHaveBeenCalledWith('chat.send', expect.objectContaining({ text: 'Hello', workspace: '/tmp/alto-scratch' }))
      expect(host.call).toHaveBeenCalledWith('workspace-layout.unassign-thread', { threadId: 'new-codex-chat' })
    } finally { session.dispose(); native.dispose() }
  })

  it('allows a failed cold Codex send to be retried', async () => {
    const host = new ControllableHost(harness([], 'stopped'))
    const session = new SessionService(host, { restoreActiveThread: false })
    const draft = { text: 'Hello', images: [], attachments: [], skills: [] }
    try {
      host.command.mockRejectedValueOnce(new Error('Codex CLI is not installed'))
      await expect(session.send(draft)).rejects.toThrow('Codex CLI is not installed')
      expect(session.snapshot().turn.tag).toBe('idle')
      host.command.mockImplementation(async (type: string) => type === 'thread.new'
        ? { thread: { id: 'new-codex-chat' } } : { threadId: 'new-codex-chat' })
      await session.send(draft)
      expect(session.snapshot().threadId).toBe('new-codex-chat')
    } finally { session.dispose() }
  })

  it('lets a remote Codex draft choose a model from the real native session before starting', async () => {
    const snapshot = harness([], 'ready')
    snapshot.codex.models = [
      { id: 'first', displayName: 'First', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
      { id: 'second', displayName: 'Second', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ]
    snapshot.extensions['session.defaults'] = { model: 'second', effort: 'high', permissionMode: 'full' }
    snapshot.extensions['agent-chats'] = { providers: [{ id: 'cloud-codex', agentId: 'codex', label: 'Codex', capabilities: {} }], threads: [] }
    const host = new ControllableHost(snapshot)
    const native = new SessionService(host, { restoreActiveThread: false })
    const session = new AgentSessionService(native, host)
    try {
      expect(native.snapshot().models).toBeUndefined()
      expect(native.snapshot().session).toMatchObject({ model: 'second', effort: 'high' })
      native.setModel('first')
      session.setProvider('cloud-codex')
      expect(session.snapshot().models?.map((model) => model.id)).toContain('second')
      expect(session.snapshot().session).toMatchObject({ model: 'second', effort: 'high' })
      session.setModel('second')
      session.setEffort('high')
      expect(session.snapshot().session).toMatchObject({ model: 'second', effort: 'high' })
      expect(session.snapshot().threadId).toBeUndefined()
      expect(host.call).not.toHaveBeenCalled()
      expect(host.command).not.toHaveBeenCalledWith('thread.new', expect.anything())
    } finally { session.dispose() }
  })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('waits for a scratch workspace without falling back to the Alto runtime', async () => {
    const unavailable = harness([], 'stopped')
    delete unavailable.extensions['session.workspace']
    const host = new ControllableHost(unavailable)
    const session = new SessionService(host, { restoreActiveThread: false })
    try {
      expect(session.snapshot().session.workspace).toBe('')
      await expect(session.send({ text: 'Hello', images: [], attachments: [], skills: [] }))
        .rejects.toThrow('scratch workspace')
      await expect(session.ensureThread()).rejects.toThrow('scratch workspace')
      expect(host.command).not.toHaveBeenCalled()

      host.reconnect(harness([], 'stopped'))
      expect(session.snapshot().session.workspace).toBe('/tmp/alto-scratch')
      host.reconnect(harness([], 'stopped'))
      expect(session.snapshot().session.workspace).toBe('/tmp/alto-scratch')
    } finally { session.dispose() }
  })

  it('preserves an explicitly selected directory when scratch defaults arrive or reconnect', () => {
    const unavailable = harness([], 'stopped')
    delete unavailable.extensions['session.workspace']
    const host = new ControllableHost(unavailable)
    const session = new SessionService(host, { initialWorkspace: '/work/selected', restoreActiveThread: false })
    try {
      host.reconnect(harness([], 'stopped'))
      expect(session.snapshot().session.workspace).toBe('/work/selected')
      host.reconnect(harness([], 'stopped'))
      expect(session.snapshot().session.workspace).toBe('/work/selected')

      session.newThread(null)
      expect(session.snapshot().session.workspace).toBe('/tmp/alto-scratch')
    } finally { session.dispose() }
  })

  it('keeps the working directory of an existing projectless conversation', async () => {
    const host = new ControllableHost(harness([], 'stopped'))
    host.command.mockResolvedValue(view([]))
    const session = new SessionService(host, { restoreActiveThread: false })
    try {
      await session.openThread(summary())
      expect(session.snapshot().session.workspace).toBe('/tmp/project')
      host.reconnect(harness([], 'stopped'))
      expect(session.snapshot().session.workspace).toBe('/tmp/project')

      session.newThread(null)
      expect(session.snapshot().session.workspace).toBe('/tmp/alto-scratch')
    } finally { session.dispose() }
  })

  it('starts projectless ACP chats in scratch without starting Codex', async () => {
    const snapshot = harness([], 'stopped')
    snapshot.extensions['agent-chats'] = { providers: [{ id: 'claude', label: 'Claude', capabilities: {} }], threads: [] }
    const host = new ControllableHost(snapshot)
    const native = new SessionService(host, { restoreActiveThread: false })
    const session = new AgentSessionService(native, host)
    host.call.mockImplementation(async (method: string) => {
      if (method === 'agent-chats.create') return {
        summary: { ...summary('acp-11111111-1111-1111-1111-111111111111'), cwd: '/tmp/alto-scratch', providerId: 'claude', providerSessionId: 'claude-session' },
        permissionMode: 'ask', turn: 'idle', activities: [], requests: [],
      }
      return null
    })
    try {
      session.setProvider('claude')
      await session.ensureThread()
      expect(host.call).toHaveBeenCalledWith('agent-chats.create', {
        providerId: 'claude', cwd: '/tmp/alto-scratch', permissionMode: 'ask',
      })
      expect(host.command).not.toHaveBeenCalled()
      expect(host.call).not.toHaveBeenCalledWith('session.codex.start', expect.anything())
    } finally { session.dispose(); native.dispose() }
  })

  it('adopts effective Codex defaults once they become available', () => {
    const host = new ControllableHost(harness([], 'starting'))
    const session = new SessionService(host)
    const ready = harness([], 'ready')
    ready.codex.models = [{
      id: 'gpt-5.6-sol',
      displayName: 'GPT-5.6 Sol',
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'max' },
      ],
    }]
    ready.extensions['session.defaults'] = {
      model: 'gpt-5.6-sol',
      effort: 'max',
      permissionMode: 'full',
    }

    try {
      expect(session.snapshot().session.permissionMode).toBe('ask')

      host.reconnect(ready)

      expect(session.snapshot().session).toEqual({
        workspace: '/tmp/alto-scratch',
        model: 'gpt-5.6-sol',
        effort: 'max',
        permissionMode: 'full',
      })

      session.setEffort('medium')
      session.setPermissionMode('ask')
      host.reconnect(ready)

      expect(session.snapshot().session.effort).toBe('medium')
      expect(session.snapshot().session.permissionMode).toBe('ask')
    } finally {
      session.dispose()
    }
  })

  it('preserves preferences chosen before Codex defaults arrive', () => {
    const host = new ControllableHost(harness([], 'stopped'))
    const session = new SessionService(host)
    try {
      session.setModel('chosen-model')
      session.setEffort('high')
      session.setPermissionMode('ask')
      const ready = harness([], 'ready')
      ready.codex.defaults = { model: 'default-model', effort: 'low', permissionMode: 'full' }
      host.reconnect(ready)
      expect(session.snapshot().session).toMatchObject({ model: 'chosen-model', effort: 'high', permissionMode: 'ask' })
    } finally { session.dispose() }
  })

  it('renames a chat through the canonical session extension', async () => {
    const host = new ControllableHost(harness([], 'ready'))
    host.call.mockResolvedValue({ threadId: 'thread-a', name: 'Renamed chat' })
    const session = new SessionService(host)

    try {
      await session.renameThread('thread-a', '  Renamed chat  ')
      expect(host.call).toHaveBeenCalledWith('session.thread.rename', {
        threadId: 'thread-a',
        name: 'Renamed chat',
      })
    } finally {
      session.dispose()
    }
  })

  it('coalesces shared history and skill requests across pane sessions', async () => {
    const host = new ControllableHost(harness([], 'ready'))
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.list' || type === 'skill.list') return Promise.resolve([])
      throw new Error(`unexpected command: ${type}`)
    })
    const resources = new SessionResources(host)
    const sessions = Array.from({ length: 6 }, () => new SessionService(host, {
      restoreActiveThread: false,
      persistActiveThread: false,
    }, resources))

    try {
      await vi.advanceTimersByTimeAsync(80)
      expect(host.command.mock.calls.filter(([type]) => type === 'thread.list')).toHaveLength(1)
      expect(host.command.mock.calls.filter(([type]) => type === 'skill.list')).toHaveLength(1)
      host.command.mockClear()

      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/completed', params: { threadId: 'background-thread' } },
      })
      await vi.advanceTimersByTimeAsync(0)

      expect(host.command.mock.calls.filter(([type]) => type === 'thread.list')).toHaveLength(1)
    } finally {
      for (const session of sessions) session.dispose()
      resources.clear()
    }
  })

  it('ignores conversation events belonging to a background thread', async () => {
    const host = new ControllableHost()
    host.command.mockResolvedValue(view([{ id: 'prompt-a', role: 'user', text: 'Selected chat' }]))
    const session = new SessionService(host)

    try {
      await session.openThread(summary())
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-b' } },
      })
      host.emit({
        type: 'codex.notification',
        payload: {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread-b', itemId: 'agent-b', delta: 'Background reply' },
        },
      })

      expect(session.snapshot().threadId).toBe('thread-a')
      expect(session.snapshot().turn.tag).toBe('idle')
      expect(session.snapshot().activities.map((activity) => activity.content)).toEqual(['Selected chat'])
    } finally {
      session.dispose()
    }
  })

  it('coalesces streamed transcript notifications to one subscriber update per frame', async () => {
    const host = new ControllableHost()
    host.command.mockResolvedValue(view([{ id: 'prompt-a', role: 'user', text: 'Selected chat' }]))
    const session = new SessionService(host)

    try {
      await session.openThread(summary())
      let emissions = 0
      const unsubscribe = session.subscribe(() => { emissions += 1 })
      for (const delta of ['One', ' two', ' three']) {
        host.emit({
          type: 'codex.notification',
          payload: {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread-a', itemId: 'agent-a', delta },
          },
        })
      }

      expect(session.snapshot().activities.at(-1)?.content).toBe('One two three')
      expect(emissions).toBe(0)

      await vi.advanceTimersByTimeAsync(16)
      expect(emissions).toBe(1)
      unsubscribe()
    } finally {
      session.dispose()
    }
  })

  it('keeps a new submission isolated from another chat that is already running', async () => {
    const host = new ControllableHost()
    let finishCreate: ((value: unknown) => void) | undefined
    let finishSend: ((value: unknown) => void) | undefined
    host.command.mockImplementation((type: string, payload: { threadId?: string }) => {
      if (type === 'thread.open') {
        return Promise.resolve(view([
          { id: 'prompt-running', role: 'user', text: 'Existing work' },
        ], payload.threadId))
      }
      if (type === 'thread.new') return new Promise((resolve) => { finishCreate = resolve })
      if (type === 'chat.send') return new Promise((resolve) => { finishSend = resolve })
      return Promise.resolve([])
    })
    const ready = harness([], 'ready')
    host.reconnect(ready)
    const running = new SessionService(host)
    const session = new SessionService(host, {
      restoreActiveThread: false,
      persistActiveThread: false,
    })

    try {
      await running.openThread(summary('thread-running'))
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-running' } },
      })
      const sent = session.send({ text: 'Start', images: [], attachments: [], skills: [] })
      expect(session.snapshot().threadId).toBeUndefined()
      expect(session.snapshot().turn.tag).toBe('sending')

      host.emit({
        type: 'codex.notification',
        payload: {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread-running', itemId: 'agent-running', delta: 'Unrelated output' },
        },
      })
      expect(session.snapshot().threadId).toBeUndefined()
      expect(session.snapshot().activities.map((activity) => activity.content)).toEqual(['Start'])

      finishCreate?.({ thread: { id: 'thread-new' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(host.command).toHaveBeenCalledWith('chat.send', expect.objectContaining({
        threadId: 'thread-new',
        text: 'Start',
      }))

      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-new' } },
      })
      host.emit({
        type: 'codex.notification',
        payload: {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread-new', itemId: 'agent-new', delta: 'Working' },
        },
      })
      finishSend?.({ threadId: 'thread-new' })
      await sent

      expect(session.snapshot().threadId).toBe('thread-new')
      expect(session.snapshot().activities.at(-1)?.content).toBe('Working')
      expect(session.snapshot().history.entries[0]).toMatchObject({
        id: 'thread-new',
        title: 'New chat',
        preview: 'Start',
        cwd: '/tmp/alto-scratch',
      })
      expect(session.snapshot().threads[0]?.id).toBe('thread-new')
    } finally {
      running.dispose()
      session.dispose()
    }
  })

  it('keeps an unscoped new chat out of workspace groups after its first message', async () => {
    const ready = harness([], 'ready')
    ready.projects.projects = [{
      id: 'project',
      name: 'Project',
      primaryRoot: '/tmp/project',
      roots: ['/tmp/project'],
    }]
    const host = new ControllableHost(ready)
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.new') return Promise.resolve({ thread: { id: 'thread-recent' } })
      if (type === 'chat.send') return Promise.resolve({ threadId: 'thread-recent' })
      return Promise.resolve(undefined)
    })
    const session = new SessionService(host, { initialProjectId: null })

    try {
      expect(session.snapshot().activeProjectId).toBeUndefined()
      expect(session.snapshot().projectScope).toBe('unscoped')

      await session.send({ text: 'A projectless chat', images: [], attachments: [], skills: [] })

      expect(host.call).toHaveBeenCalledWith('workspace-layout.unassign-thread', {
        threadId: 'thread-recent',
      })
      expect(session.snapshot().history.entries[0]?.id).toBe('thread-recent')
      expect(session.snapshot().history.entries[0]?.projectId).toBeUndefined()
      expect(session.snapshot().projectScope).toBe('unscoped')
    } finally {
      session.dispose()
    }
  })

  it('keeps an early semantic title when accepting a new thread', async () => {
    const host = new ControllableHost()
    let finishSend: ((value: unknown) => void) | undefined
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.new') return Promise.resolve({ thread: { id: 'thread-new' } })
      if (type === 'chat.send') return new Promise((resolve) => { finishSend = resolve })
      return Promise.resolve([])
    })
    host.reconnect(harness([], 'ready'))
    const session = new SessionService(host)

    try {
      const sent = session.send({ text: 'Inspect the pane lifecycle', images: [], attachments: [], skills: [] })
      await vi.advanceTimersByTimeAsync(0)
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-new' } },
      })
      host.emit({
        type: 'codex.notification',
        payload: {
          method: 'thread/name/updated',
          params: { threadId: 'thread-new', threadName: 'Pane lifecycle' },
        },
      })
      finishSend?.({ threadId: 'thread-new' })
      await sent

      expect(session.snapshot().history.entries[0]).toMatchObject({
        id: 'thread-new',
        title: 'Pane lifecycle',
        preview: 'Inspect the pane lifecycle',
      })
    } finally {
      session.dispose()
    }
  })

  it('uses resumed thread settings and honors direct-input capability', async () => {
    const ready = harness([], 'ready')
    ready.codex.threadStates = {
      'thread-a': { status: { type: 'idle' }, canAcceptDirectInput: false },
    }
    ready.codex.threadSettings = {
      'thread-a': {
        workspace: '/tmp/effective-worktree',
        permissionMode: 'full',
        model: 'gpt-effective',
        effort: 'high',
        modelProvider: 'openai',
        canAcceptDirectInput: false,
      },
    }
    const host = new ControllableHost(ready)
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.open') return Promise.resolve({
        ...view([{ id: 'prompt-a', role: 'user', text: 'Existing prompt' }]),
        session: ready.codex.threadSettings?.['thread-a'],
      })
      return Promise.resolve([])
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary())

      expect(session.snapshot()).toMatchObject({
        session: {
          workspace: '/tmp/effective-worktree',
          permissionMode: 'full',
          model: 'gpt-effective',
          effort: 'high',
        },
        canAcceptDirectInput: false,
        turn: { tag: 'idle' },
      })

      await session.send({ text: 'Must not send', images: [], attachments: [], skills: [] })
      expect(host.command.mock.calls.filter(([type]) => type === 'chat.send')).toHaveLength(0)
    } finally {
      session.dispose()
    }
  })

  it('renders steering input before app-server acknowledges it', async () => {
    const host = new ControllableHost()
    let finishSteer: (() => void) | undefined
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.open') {
        return Promise.resolve(view([{ id: 'prompt-a', role: 'user', text: 'Initial prompt' }]))
      }
      if (type === 'turn.steer') {
        return new Promise<void>((resolve) => { finishSteer = resolve })
      }
      return Promise.resolve([])
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary())
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-a' } },
      })

      const steering = session.steer({ text: '  Change course  ', images: [], attachments: [], skills: [] })
      expect(session.snapshot().activities.map((activity) => activity.content)).toEqual([
        'Initial prompt',
        'Change course',
      ])
      expect(session.snapshot().activities[1]?.continuesTurn).toBe(true)

      host.emit({
        type: 'codex.notification',
        payload: {
          method: 'item/started',
          params: {
            threadId: 'thread-a',
            item: { id: 'steer-1', type: 'userMessage', content: [{ type: 'text', text: 'Change course' }] },
          },
        },
      })
      expect(session.snapshot().activities.filter((activity) => (
        activity.kind === 'user' && activity.content === 'Change course'
      ))).toHaveLength(1)

      finishSteer?.()
      await steering
    } finally {
      session.dispose()
    }
  })

  it('shows a queued submission started by App Server without a local send callback', async () => {
    const host = new ControllableHost()
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.open') {
        return Promise.resolve(view([{ id: 'prompt-a', role: 'user', text: 'Initial prompt' }]))
      }
      return Promise.resolve([])
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary())
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-2' } } },
      })

      for (const method of ['item/started', 'item/completed']) host.emit({
        type: 'codex.notification',
        payload: { method, params: {
          threadId: 'thread-a', turnId: 'turn-2',
          item: { id: 'queued-input', type: 'userMessage', content: [{ type: 'text', text: 'Pick this up next' }] },
        } },
      })

      expect(session.snapshot().activities.filter((activity) => (
        activity.kind === 'user' && activity.content === 'Pick this up next'
      ))).toHaveLength(1)
      expect(session.snapshot().activities.at(-1)).toMatchObject({
        threadId: 'thread-a',
        turnId: 'turn-2',
        kind: 'user',
        content: 'Pick this up next',
      })
      expect(session.snapshot().activities.at(-1)?.continuesTurn).toBeUndefined()
      expect(session.snapshot().activities[0]?.turnId).toBeUndefined()
    } finally {
      session.dispose()
    }
  })

  it('shows queued input from turn snapshots and keeps messages isolated by pane', async () => {
    const host = new ControllableHost()
    host.command.mockImplementation((type: string) => type === 'thread.open'
      ? Promise.resolve(view([])) : Promise.resolve([]))
    const session = new SessionService(host)
    try {
      await session.openThread(summary())
      const item = { id: 'input', type: 'userMessage', content: [
        { type: 'text', text: 'Follow-up' },
        { type: 'mention', name: 'plan.md', path: '/tmp/plan.md' },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
      ] }
      const emit = (threadId: string, turnId: string, method: string): void => host.emit({
        type: 'codex.notification', payload: { method, params: { threadId, turn: { id: turnId, items: [item] } } },
      })
      emit('thread-b', 'other-turn', 'turn/started')
      expect(session.snapshot().activities).toEqual([])
      emit('thread-a', 'turn-1', 'turn/started')
      emit('thread-a', 'turn-1', 'turn/completed')
      expect(session.snapshot().activities).toMatchObject([{
        id: 'user:thread-a:turn-1:input', content: 'Follow-up',
        images: [{ url: 'data:image/png;base64,AAAA' }],
        attachments: [{ name: 'plan.md', path: '/tmp/plan.md' }],
      }])
      emit('thread-a', 'turn-2', 'turn/started')
      expect(session.snapshot().activities.filter((activity) => activity.kind === 'user')).toHaveLength(2)
    } finally { session.dispose() }
  })

  it('switches to another chat immediately while the current chat is running', async () => {
    const host = new ControllableHost()
    let finishOpen: ((value: ThreadView) => void) | undefined
    host.command.mockImplementation((type: string, payload: { threadId?: string }) => {
      if (type !== 'thread.open') return Promise.resolve([])
      if (payload.threadId === 'thread-a') {
        return Promise.resolve(view([{ id: 'prompt-a', role: 'user', text: 'Chat A' }], 'thread-a'))
      }
      return new Promise((resolve) => { finishOpen = resolve })
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary('thread-a'))
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-a' } },
      })
      expect(session.snapshot().turn.tag).toBe('running')

      const opening = session.openThread(summary('thread-b'))
      expect(session.snapshot()).toMatchObject({ threadId: 'thread-b', turn: { tag: 'idle' } })
      expect(session.snapshot().activities).toEqual([])

      finishOpen?.(view([{ id: 'prompt-b', role: 'user', text: 'Chat B' }], 'thread-b'))
      await opening
      expect(session.snapshot().activities.map((activity) => activity.content)).toEqual(['Chat B'])
    } finally {
      session.dispose()
    }
  })

  it('does not jump back when a submitted turn is accepted after navigation', async () => {
    const host = new ControllableHost()
    let finishSend: ((value: unknown) => void) | undefined
    host.command.mockImplementation((type: string, payload: { threadId?: string }) => {
      if (type === 'chat.send') return new Promise((resolve) => { finishSend = resolve })
      if (type === 'thread.open') {
        const id = payload.threadId ?? 'thread-a'
        return Promise.resolve(view([{ id: `prompt-${id}`, role: 'user', text: id }], id))
      }
      return Promise.resolve([])
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary('thread-a'))
      const sent = session.send({ text: 'Run in A', images: [], attachments: [], skills: [] })
      expect(session.snapshot().turn.tag).toBe('sending')

      await session.openThread(summary('thread-b'))
      expect(session.snapshot()).toMatchObject({ threadId: 'thread-b', turn: { tag: 'idle' } })

      finishSend?.({ threadId: 'thread-a' })
      await sent
      expect(session.snapshot()).toMatchObject({ threadId: 'thread-b', turn: { tag: 'idle' } })
      expect(session.snapshot().activities.map((activity) => activity.content)).toEqual(['thread-b'])
    } finally {
      session.dispose()
    }
  })

  it('recovers a running chat after a dropped open without losing output or restarting its turn', async () => {
    const host = new ControllableHost()
    let finishPage!: (page: Pick<ThreadView, 'messages' | 'olderCursor'>) => void
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.open') return Promise.reject(new Error('the harness disconnected'))
      if (type === 'thread.page') return new Promise(resolve => { finishPage = resolve })
      if (type === 'thread.list') return Promise.resolve([summary()])
      return Promise.resolve([])
    })
    const session = new SessionService(host)
    try {
      await session.openThread(summary())
      const active = harness(['thread-a'], 'ready')
      active.codex.threadStates = { 'thread-a': { status: { type: 'active' } } }
      host.reconnect(active)
      expect(session.snapshot().turn.tag).toBe('running')
      expect(host.command).toHaveBeenCalledWith('thread.page', expect.objectContaining({ threadId: 'thread-a' }))
      host.emit({ type: 'codex.notification', payload: {
        method: 'item/agentMessage/delta', params: { threadId: 'thread-a', itemId: 'answer', delta: 'New output' },
      } })
      finishPage({ messages: [
        { id: 'prompt', role: 'user', text: 'Before disconnect' },
        { id: 'answer', role: 'agent', text: 'New' },
      ], olderCursor: 'earlier' })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.snapshot().activities.map(item => item.content)).toEqual(['Before disconnect', 'New output'])
      expect(session.snapshot()).toMatchObject({ turn: { tag: 'running' }, hasEarlierActivities: true })
      expect(host.command.mock.calls.filter(([type]) => type === 'thread.open')).toHaveLength(1)
    } finally { session.dispose() }
  })

  it('keeps a turn completed while a remounted active chat is recovering its history', async () => {
    const active = harness(['thread-a'], 'ready')
    active.codex.threadStates = { 'thread-a': { status: { type: 'active' } } }
    const host = new ControllableHost(active)
    let finishPage!: (page: Pick<ThreadView, 'messages'>) => void
    host.command.mockImplementation((type: string) => type === 'thread.page'
      ? new Promise(resolve => { finishPage = resolve })
      : Promise.resolve([]))
    const session = new SessionService(host)
    try {
      const opening = session.openThread(summary())
      host.emit({ type: 'codex.notification', payload: {
        method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-1', status: 'completed', items: [
          { type: 'userMessage', id: 'prompt', content: [{ type: 'text', text: 'Original request' }] },
        ] } },
      } })
      finishPage({ messages: [{ id: 'thread-a:turn-1:prompt', role: 'user', text: 'Original request' }] })
      await opening
      expect(session.snapshot().turn.tag).toBe('idle')
      expect(session.snapshot().activities.map(item => item.content)).toEqual(['Original request'])
    } finally { session.dispose() }
  })

  it('reads an already active chat without resuming it and ignores late history after navigation', async () => {
    const active = harness(['thread-a'], 'ready')
    active.codex.threadStates = { 'thread-a': { status: { type: 'active' } } }
    const host = new ControllableHost(active)
    let finishPage!: (page: Pick<ThreadView, 'messages'>) => void
    host.command.mockImplementation((type: string, payload: { threadId?: string }) => {
      if (type === 'thread.page') return new Promise(resolve => { finishPage = resolve })
      if (type === 'thread.open') return Promise.resolve(view([{ id: 'another', role: 'user', text: 'Other chat' }], payload.threadId))
      return Promise.resolve([])
    })
    const session = new SessionService(host)
    try {
      const opening = session.openThread(summary())
      expect(host.command).not.toHaveBeenCalledWith('thread.open', expect.anything())
      await session.openThread(summary('thread-b'))
      finishPage({ messages: [{ id: 'prompt', role: 'user', text: 'First chat' }] })
      await opening
      expect(session.snapshot().threadId).toBe('thread-b')
      expect(session.snapshot().activities.map(item => item.content)).toEqual(['Other chat'])
    } finally { session.dispose() }
  })

  it('reloads an inactive selected thread after reconnecting', async () => {
    const host = new ControllableHost()
    let current = view([{ id: 'prompt-a', role: 'user', text: 'Before disconnect' }])
    host.command.mockImplementation((type: string) => {
      if (type === 'thread.open') return Promise.resolve(current)
      if (type === 'thread.list') return Promise.resolve([summary()])
      if (type === 'skill.list') return Promise.resolve([])
      throw new Error(`unexpected command: ${type}`)
    })
    const session = new SessionService(host)

    try {
      await session.openThread(summary())
      host.emit({
        type: 'codex.notification',
        payload: { method: 'turn/started', params: { threadId: 'thread-a' } },
      })
      expect(session.snapshot().turn.tag).toBe('running')

      current = view([
        { id: 'prompt-a', role: 'user', text: 'Before disconnect' },
        { id: 'reply-a', role: 'agent', text: 'Finished while disconnected' },
      ])
      host.reconnect(harness([], 'ready'))
      await vi.advanceTimersByTimeAsync(0)

      expect(session.snapshot().turn.tag).toBe('idle')
      expect(session.snapshot().activities.at(-1)?.content).toBe('Finished while disconnected')
      expect(host.command.mock.calls.filter(([type]) => type === 'thread.open')).toHaveLength(2)
    } finally {
      session.dispose()
    }
  })
})
