import { readFileSync } from 'node:fs'
import * as acp from '@agentclientprotocol/sdk'
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import acpPlugin, { AcpProcessProvider, type AcpProcessProviderOptions } from '../program/plugins/acp-provider.js'
import acpProvidersPlugin from '../program/plugins/acp-providers.js'
import { configOptions } from '../program/plugins/acp-format.js'
import { entriesOf, parseProgramProfile } from '../src/server/program-profile.js'
import { agentRegistryPlugin, type AgentEvent } from '../src/server/services/agent-registry.js'

const models = {
  currentModelId: 'auto',
  availableModels: [
    { modelId: 'auto', name: 'Auto', description: 'Let Gemini choose' },
    { modelId: 'gemini-test-flash', name: 'Flash' },
  ],
}
const modes = {
  currentModeId: 'default',
  availableModes: [{ id: 'default', name: 'Default', description: 'Prompts for approval' }, { id: 'plan', name: 'Plan' }],
}
const setupHint = 'Run `gemini` in a terminal to sign in, then select Gemini again.'
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

function fixture(agent: acp.AgentApp, options: Partial<Pick<AcpProcessProviderOptions, 'id' | 'prepareGeminiReasoning' | 'command' | 'args'>> = {}, authenticateWithGeminiKey = false) {
  const provider = new AcpProcessProvider({
    id: 'gemini', label: 'Gemini', command: 'gemini', setupHint, ...options,
    openConnection: client => {
      const toAgent = new TransformStream<Uint8Array>()
      const toClient = new TransformStream<Uint8Array>()
      const remote = agent.connect(acp.ndJsonStream(toClient.writable, toAgent.readable))
      const connection = client.connect(acp.ndJsonStream(toAgent.writable, toClient.readable))
      return { connection, authenticateWithGeminiKey, close: () => { connection.close(); remote.close() } }
    },
  })
  cleanup.push(() => provider.stop())
  const events: AgentEvent[] = []
  provider.subscribe(event => events.push(event))
  return { provider, events }
}

function gemini() {
  return acp.agent({ name: 'gemini-cli' })
    .onRequest('initialize', () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true } },
    }))
}

describe('Gemini ACP integration', () => {
  it('forgets a missing worker without restarting its siblings or resubmitting the prompt', async () => {
    const sent = vi.fn()
    let count = 0
    const agent = acp.agent().onRequest('initialize', () => ({ protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }))
      .onRequest('session/new', () => ({ sessionId: `session-${++count}` }))
      .onRequest('session/resume', () => ({}))
      .onRequest('session/prompt', ctx => {
        sent(ctx.params.sessionId)
        if (sent.mock.calls.length === 1) throw new acp.RequestError(-32002, 'Session not found: session-1')
        return { stopReason: 'end_turn' as const }
      })
      .onRequest('session/close', () => { throw new acp.RequestError(-32002, 'Session not found') })
    const { provider, events } = fixture(agent, { command: 'agy', args: ['acp', '--process-per-session'] })
    const options = { cwd: '/tmp', permissionMode: 'ask' as const }
    await provider.createSession(options)
    await provider.createSession(options)
    await provider.prompt('session-1', [{ type: 'text', text: 'Hello' }])
    await vi.waitFor(() => expect(events.some(e => e.type === 'turn.failed')).toBe(true))
    expect(provider.snapshot()).toMatchObject({ status: 'ready', activeSessionIds: ['session-2'] })
    expect(events.filter(e => e.type === 'turn.failed')).toMatchObject([{ message: expect.stringMatching(/resume/i) }])
    expect(sent).toHaveBeenCalledExactlyOnceWith('session-1')
    await provider.loadSession('session-1', { ...options, hasTranscript: true })
    await provider.prompt('session-1', [{ type: 'text', text: 'Try again' }])
    await vi.waitFor(() => expect(events.some(e => e.type === 'turn.completed')).toBe(true))
    await provider.closeSession('session-2')
    expect(provider.snapshot().activeSessionIds).toEqual(['session-1'])
    expect(events.filter(e => e.type === 'session.closed')).toHaveLength(2)
  })

  it('evicts only missing sessions on an Antigravity configuration error', async () => {
    const model = { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'neon',
      options: [{ value: 'neon', name: 'Neon' }] } satisfies acp.SessionConfigOption
    let missing = false
    const agent = gemini().onRequest('session/new', () => ({ sessionId: 'worker', configOptions: [model] }))
      .onRequest('session/set_config_option', () => {
        if (missing) throw new acp.RequestError(-32002, 'Session not found: worker')
        throw new acp.RequestError(-32602, 'Invalid model')
      })
    const { provider } = fixture(agent, { command: 'agy', args: ['acp', '--process-per-session'] })
    await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    await expect(provider.configure('worker', 'model', 'neon')).rejects.toThrow('Invalid model')
    expect(provider.snapshot().activeSessionIds).toEqual(['worker'])
    missing = true
    await expect(provider.configure('worker', 'model', 'neon')).rejects.toThrow('Session not found')
    expect(provider.snapshot().activeSessionIds).toEqual([])
  })

  it('resumes a saved transcript without replay and still receives the native configuration', async () => {
    const resumed = vi.fn()
    const loaded = vi.fn()
    const model = { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'fixture-neon',
      options: [{ value: 'fixture-neon', name: 'Gemini 4 Neon' }] } satisfies acp.SessionConfigOption
    const agent = acp.agent().onRequest('initialize', () => ({ protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } }))
      .onRequest('session/resume', async ctx => {
        resumed(ctx.params)
        await ctx.client.notify('session/update', { sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: [model] } })
        return {}
      })
      .onRequest('session/load', ctx => { loaded(ctx.params); return {} })
    const { provider, events } = fixture(agent, { command: 'agy' })
    const options = { cwd: '/tmp', permissionMode: 'ask' as const, additionalDirectories: ['/tmp/code'],
      mcpServers: [{ type: 'http' as const, name: 'workspace', url: 'http://localhost:1/tools' }] }
    const saved = await provider.loadSession('saved', { ...options, hasTranscript: true })
    expect(resumed).toHaveBeenCalledWith({ sessionId: 'saved', cwd: '/tmp', additionalDirectories: ['/tmp/code'],
      mcpServers: [{ ...options.mcpServers[0], headers: [] }] })
    expect(saved.configOptions).toEqual(configOptions({ configOptions: [model] }))
    expect(events.some(event => event.type === 'session.replay')).toBe(false)
    await provider.loadSession('discovered', options)
    expect(loaded).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'discovered' }))
    expect(events.filter(event => event.type === 'session.replay')).toHaveLength(2)
  })

  it.each([
    { code: -32601, loadSession: true, fallback: true },
    { code: -32601, loadSession: false, fallback: false },
    { code: -32603, loadSession: true, fallback: false },
  ])('only falls back for unsupported resume with load advertised ($code, load=$loadSession)', async ({ code, loadSession, fallback }) => {
    const loaded = vi.fn()
    const agent = acp.agent().onRequest('initialize', () => ({ protocolVersion: 1,
      agentCapabilities: { loadSession, sessionCapabilities: { resume: {} } } }))
      .onRequest('session/resume', () => { throw new acp.RequestError(code, 'Resume failed') })
      .onRequest('session/load', () => { loaded(); return {} })
    const { provider, events } = fixture(agent, { command: 'agy' })
    const opening = provider.loadSession('saved', { cwd: '/tmp', permissionMode: 'ask', hasTranscript: true })
    if (fallback) await expect(opening).resolves.toMatchObject({ id: 'saved' })
    else await expect(opening).rejects.toMatchObject({ code })
    expect(loaded).toHaveBeenCalledTimes(fallback ? 1 : 0)
    expect(events.some(event => event.type === 'session.replay')).toBe(fallback)
  })

  it('treats nullable capabilities as absent and never times out a slow replay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finish!: () => void
    const agent = acp.agent().onRequest('initialize', () => ({ protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: null, close: null, list: null } } }))
      .onRequest('session/load', () => new Promise(resolve => { finish = () => resolve({}) }))
    const { provider } = fixture(agent, { command: 'agy', args: ['acp', '--process-per-session'] })
    try {
      const opening = provider.loadSession('saved', { cwd: '/tmp', permissionMode: 'ask', hasTranscript: true })
      await vi.advanceTimersByTimeAsync(90_000)
      finish()
      await opening
      expect(provider.snapshot()).toMatchObject({ status: 'ready', capabilities: { sessionList: false } })
      expect(provider.canReleaseSession('saved')).toBe(false)
      await provider.closeSession('saved')
    } finally { vi.useRealTimers() }
  })

  it('only permits release of an idle, recoverable Antigravity worker', async () => {
    let finish!: () => void
    let peer!: acp.AgentContext
    const agent = acp.agent().onRequest('initialize', () => ({ protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }))
      .onRequest('session/new', ctx => { peer = ctx.client; return { sessionId: 'worker' } })
      .onRequest('session/prompt', () => new Promise(resolve => { finish = () => resolve({ stopReason: 'end_turn' }) }))
      .onRequest('session/close', () => ({}))
    const { provider, events } = fixture(agent, { command: 'agy', args: ['acp', '--process-per-session'] })
    await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(provider.canReleaseSession('worker')).toBe(true)
    const decision = peer.request('session/request_permission', { sessionId: 'worker', toolCall: { toolCallId: 'tool', title: 'Test' },
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] })
    await vi.waitFor(() => expect(events.some(event => event.type === 'permission.requested')).toBe(true))
    expect(provider.canReleaseSession('worker')).toBe(false)
    const request = events.find(event => event.type === 'permission.requested')!
    await provider.resolvePermission(request.requestId, 'yes')
    await decision
    await provider.prompt('worker', [{ type: 'text', text: 'Test' }])
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(provider.canReleaseSession('worker')).toBe(false)
    finish()
    await vi.waitFor(() => expect(provider.canReleaseSession('worker')).toBe(true))
    const closed = provider.closeSession('worker')
    expect(provider.canReleaseSession('worker')).toBe(false)
    await closed
    expect(provider.canReleaseSession('worker')).toBe(false)
    const shared = fixture(agent, { command: 'agy', args: ['acp'] }).provider
    await shared.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(shared.canReleaseSession('worker')).toBe(false)
  })

  it('registers the native Antigravity provider without starting a session or fabricating a catalog', async () => {
    const profile = parseProgramProfile(readFileSync(new URL('../program/cordis.json', import.meta.url), 'utf8'))
    const entry = entriesOf(profile).find(({ entry }) => entry.id === 'gemini-acp')!.entry
    expect(entry).toMatchObject({ enabled: true, module: 'plugins/acp-provider.ts', config: {
      id: 'gemini', command: 'agy', args: ['acp', '--process-per-session'],
    } })
    expect(entriesOf(profile).find(({ entry }) => entry.id === 'gemini-vertex-acp')).toBeUndefined()
    const providersEntry = entriesOf(profile).find(({ entry }) => entry.id === 'acp-providers')!.entry
    expect(providersEntry).toMatchObject({ enabled: true, module: 'plugins/acp-providers.ts' })
    const root = new Context()
    const registry = await root.plugin(agentRegistryPlugin)
    cleanup.push(() => registry.dispose())
    const host = await root.plugin(acpProvidersPlugin)
    cleanup.push(() => host.dispose())
    const fiber = await root.plugin(acpPlugin, entry.config as unknown as AcpProcessProviderOptions)
    cleanup.push(() => fiber.dispose())
    const provider = root.agents.provider('gemini').snapshot()
    expect(provider).toMatchObject({
      protocol: 'acp', status: 'stopped', activeSessionIds: [], configOptions: [],
    })
    const external = await root.plugin({
      inject: ['acpProviders'],
      apply: (ctx) => {
        ctx.acpProviders.register(ctx, {
          id: 'gemini-vertex',
          label: 'Gemini (Vertex)',
          command: 'agy',
          args: ['acp', '--process-per-session'],
        })
      },
    })
    cleanup.push(() => external.dispose())
    expect(root.agents.provider('gemini-vertex').snapshot()).toMatchObject({
      protocol: 'acp', status: 'stopped', activeSessionIds: [], configOptions: [],
    })
    await external.dispose()
    expect(() => root.agents.provider('gemini-vertex')).toThrow()
    await fiber.dispose()
    expect(() => root.agents.provider('gemini')).toThrow()
  })

  it('retries native Antigravity discovery with an advertised API-key method only if authentication is required', async () => {
    const model = { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'carbon-pro',
      options: [{ value: 'carbon-pro', name: 'Gemini 4 Carbon' }] } satisfies acp.SessionConfigOption
    const effort = { id: 'effort', name: 'Thinking level', type: 'select', category: 'thought_level', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'extra', name: 'Extra' }] } satisfies acp.SessionConfigOption
    let ready = false
    const calls: string[] = []
    const agent = acp.agent({ name: 'antigravity' })
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {},
        authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }] }))
      .onRequest('authenticate', ctx => { calls.push(ctx.params.methodId); ready = true; return {} })
      .onRequest('session/new', () => {
        calls.push('session/new')
        if (!ready) throw acp.RequestError.authRequired()
        return { sessionId: 'native', configOptions: [model, effort] }
      })
      .onRequest('session/set_config_option', ctx => {
        calls.push(`${ctx.params.configId}=${ctx.params.value}`)
        return { configOptions: [model, { ...effort, currentValue: String(ctx.params.value) }] }
      })
    const { provider } = fixture(agent, { command: '/bin/agy' }, true)
    expect(provider.snapshot().configOptions).toEqual([])
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions).toEqual(configOptions({ configOptions: [model, effort] }))
    await provider.configure(session.id, 'effort', 'extra')
    expect(calls).toEqual(['session/new', 'gemini-api-key', 'session/new', 'effort=extra'])
  })

  it.each(['valid', 'expired', 'unavailable'] as const)('requires the project identity before opening a Vertex session with %s credentials', async state => {
    const contacted: string[] = []
    const methods = [{ id: 'oauth-personal', name: 'Google account' }, { id: 'gemini-api-key', name: 'Gemini API key' }]
    if (state !== 'unavailable') methods.push({ id: 'agent-platform', name: 'Vertex AI' })
    const agent = acp.agent({ name: 'antigravity' })
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: methods }))
      .onRequest('authenticate', ctx => {
        contacted.push(ctx.params.methodId)
        if (state === 'expired') throw new acp.RequestError(-32000, 'Authentication required', { error_subtype: 'invalid_rapt' })
        return {}
      })
      .onRequest('session/new', () => { contacted.push('session/new'); return { sessionId: 'vertex-chat', configOptions: [] } })
    const { provider } = fixture(agent, { id: 'gemini-vertex', command: 'agy' }, true)
    expect(provider.snapshot().configOptions).toEqual([])
    const opened = provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    if (state === 'valid') {
      await expect(opened).resolves.toMatchObject({ id: 'vertex-chat' })
      expect(contacted).toEqual(['agent-platform', 'session/new'])
    } else {
      await expect(opened).rejects.toThrow(state === 'expired' ? 'gcloud auth application-default login' : 'did not advertise Vertex')
      expect(contacted).toEqual(state === 'expired' ? ['agent-platform'] : [])
    }
  })

  it('keeps a stale Pi Gemini selection out of the picker and allows choosing another model before sending', async () => {
    const model = { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'deployment-1',
      options: [{ value: 'deployment-1', name: 'Gemini 4 Carbon' }, { value: 'other', name: 'Other' }] } satisfies acp.SessionConfigOption
    const setConfig = vi.fn()
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'pi-chat', configOptions: [model] }))
      .onRequest('session/set_config_option', ctx => {
        setConfig(ctx.params.value)
        return { configOptions: [{ ...model, currentValue: String(ctx.params.value) }] }
      })
      .onRequest('session/prompt', () => ({ stopReason: 'end_turn' })), { id: 'pi' })
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions?.[0]?.options).toEqual([{ value: 'other', name: 'Other' }])
    await expect(provider.prompt(session.id, [{ type: 'text', text: 'Hello' }])).rejects.toThrow('Antigravity')
    await expect(provider.configure(session.id, model.id, 'deployment-1')).rejects.toThrow('Antigravity')
    expect(setConfig).not.toHaveBeenCalled()
    await provider.configure(session.id, model.id, 'other')
    await expect(provider.prompt(session.id, [{ type: 'text', text: 'Hello' }])).resolves.toMatchObject({ sessionId: session.id })
  })

  it('round-trips the legacy model API through the SDK transport and streams through the shared provider', async () => {
    const setModel = vi.fn()
    const setMode = vi.fn()
    const agent = gemini()
      .onRequest('session/new', ctx => {
        expect(ctx.params.mcpServers).toEqual([{ type: 'http', name: 'alto', url: 'http://127.0.0.1:1234/mcp', headers: [] }])
        return { sessionId: 'gemini-session', models, modes }
      })
      .onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), ctx => {
        setModel(ctx.params)
        return {}
      })
      .onRequest('session/set_mode', ctx => { setMode(ctx.params); return {} })
      .onRequest('session/prompt', async ctx => {
        expect(ctx.params.prompt).toEqual([{ type: 'text', text: 'Hello Gemini' }])
        await ctx.client.notify('session/update', { sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from Gemini' } } })
        return { stopReason: 'end_turn' }
      })
    const { provider, events } = fixture(agent)
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask',
      mcpServers: [{ type: 'http', name: 'alto', url: 'http://127.0.0.1:1234/mcp' }] })
    expect(session.configOptions?.find(option => option.category === 'model')).toMatchObject({
      id: '__model', currentValue: 'auto', options: expect.arrayContaining([
        { value: 'auto', name: 'Auto', description: 'Let Gemini choose' },
        { value: 'gemini-test-flash', name: 'Flash' },
      ]),
    })
    await expect(provider.configure(session.id, '__mode', 'unoffered-mode')).rejects.toThrow('Invalid agent configuration')
    expect(setModel).not.toHaveBeenCalled()
    const configured = await provider.configure(session.id, '__model', 'gemini-test-flash')
    expect(setModel).toHaveBeenCalledWith({ sessionId: session.id, modelId: 'gemini-test-flash' })
    expect(configured.find(option => option.category === 'model')?.currentValue).toBe('gemini-test-flash')
    expect(events).toContainEqual(expect.objectContaining({ type: 'config.updated', providerId: 'gemini',
      sessionId: session.id, configOptions: configured }))
    await provider.configure(session.id, '__mode', 'plan')
    expect(setMode).toHaveBeenCalledWith({ sessionId: session.id, modeId: 'plan' })
    await provider.prompt(session.id, [{ type: 'text', text: 'Hello Gemini' }])
    await vi.waitFor(() => expect(events.some(event => event.type === 'turn.completed')).toBe(true))
    expect(events).toContainEqual(expect.objectContaining({ type: 'message.delta', providerId: 'gemini',
      content: { type: 'text', text: 'Hello from Gemini' } }))
    expect(provider.snapshot().capabilities).toMatchObject({ images: true, mcpServers: true, steering: false })
  })

  it('discovers new model IDs for drafts and refreshes the choices of an open legacy session', async () => {
    const setModel = vi.fn()
    const { provider, events } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'legacy', models, modes }))
      .onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), ctx => {
        setModel(ctx.params)
        if (ctx.params.modelId === 'gemini-test-retired') throw new Error('The model was retired')
        return {}
      }))
    const first = { value: 'gemini-future-one', name: 'Future One' }
    const retired = { value: 'gemini-test-retired', name: 'Retired' }
    const next = { value: 'gemini-future-two', name: 'Future Two' }
    provider.setGeminiModels([first, retired])
    expect(provider.snapshot()).toMatchObject({
      status: 'stopped', configOptions: [{ options: expect.arrayContaining([first, retired]) }],
    })

    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions?.find(option => option.id === '__model')?.options).toContainEqual(first)
    await provider.configure(session.id, '__model', first.value)
    expect(setModel).toHaveBeenCalledWith({ sessionId: session.id, modelId: first.value })

    provider.setGeminiModels([next])
    const model = provider.snapshot().configOptions?.find(option => option.id === '__model')
    expect(model).toMatchObject({ currentValue: first.value, options: expect.arrayContaining([
      next, { value: 'gemini-test-flash', name: 'Flash' },
    ]) })
    expect(model?.options).not.toContainEqual(retired)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'config.updated', sessionId: session.id, configOptions: expect.arrayContaining([model]),
    }))
    await expect(provider.configure(session.id, '__model', retired.value)).rejects.toThrow('The model was retired')
    expect(setModel).toHaveBeenLastCalledWith({ sessionId: session.id, modelId: retired.value })
    expect(provider.snapshot().configOptions?.find(option => option.id === '__model')).toMatchObject({
      currentValue: first.value,
    })
    expect(provider.snapshot().configOptions?.find(option => option.id === '__model')?.options).not.toContainEqual(retired)
    await provider.configure(session.id, '__model', next.value)
    expect(setModel).toHaveBeenLastCalledWith({ sessionId: session.id, modelId: next.value })
  })

  it('resumes the exact saved session and can select Argon through the legacy setter', async () => {
    const load = vi.fn()
    const setModel = vi.fn()
    const { provider } = fixture(gemini().onRequest('session/load', ctx => {
      load(ctx.params)
      return { models, modes }
    }).onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), ctx => {
      setModel(ctx.params)
      return {}
    }))
    const session = await provider.loadSession('saved-gemini', { cwd: '/tmp', permissionMode: 'ask' })
    expect(load).toHaveBeenCalledWith({ sessionId: 'saved-gemini', cwd: '/tmp', mcpServers: [] })
    expect(session).toMatchObject({ id: 'saved-gemini', providerId: 'gemini' })
    expect(session.configOptions?.some(option => option.category === 'model')).toBe(true)
    await provider.configure(session.id, '__model', 'gemini-4-argon')
    expect(setModel).toHaveBeenCalledWith({ sessionId: 'saved-gemini', modelId: 'gemini-4-argon' })
    expect(provider.snapshot().configOptions?.some(option => option.category === 'thought_level')).toBe(false)
  })

  it('lets the legacy agent validate a custom model and retains the previous choice on rejection', async () => {
    const configured = vi.fn()
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'custom-model', models, modes }))
      .onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), ctx => {
        configured(ctx.params)
        if (ctx.params.modelId === 'rejected-model') throw new Error('Gemini cannot use rejected-model')
        return {}
      }))
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    const updated = await provider.configure(session.id, '__model', ' gemini-new-custom-model ')
    expect(configured).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id, modelId: 'gemini-new-custom-model' })
    expect(updated.find(option => option.category === 'model')).toMatchObject({ currentValue: 'gemini-new-custom-model', allowCustom: true })
    await expect(provider.configure(session.id, '__model', 'rejected-model')).rejects.toThrow('Gemini cannot use rejected-model')
    expect(provider.snapshot().configOptions?.find(option => option.category === 'model')?.currentValue).toBe('gemini-new-custom-model')
  })

  it('keeps an explicit empty modern catalog authoritative after its discovery session closes', async () => {
    const { provider } = fixture(gemini().onRequest('session/new', () => ({
      sessionId: 'empty', configOptions: [], models, modes,
    })), { prepareGeminiReasoning: async () => {} })
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions).toEqual([])
    await expect(provider.configure(session.id, '__model', 'gemini-4-argon')).rejects.toThrow('Invalid agent configuration')
    await provider.closeSession(session.id)
    expect(provider.snapshot().configOptions).toEqual([])
  })

  it('forwards a modern agent’s own reasoning choices even when its ID matches the legacy control', async () => {
    const setConfig = vi.fn()
    const setModel = vi.fn()
    const model = { id: '__model', name: 'Model', type: 'select', category: 'model',
      currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Carbon' }] } satisfies acp.SessionConfigOption
    const nativeReasoning = { id: 'gemini-thinking', name: 'Provider effort', type: 'select', category: 'thought_level',
      currentValue: 'automatic', options: [{ value: 'automatic', name: 'Automatic' }, { value: 'extended', name: 'Extended' }] } satisfies acp.SessionConfigOption
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'native-reasoning', configOptions: [model, nativeReasoning] }))
      .onRequest('session/set_config_option', ctx => {
        setConfig(ctx.params)
        return { configOptions: [model, { ...nativeReasoning, currentValue: String(ctx.params.value) }] }
      })
      .onRequest('session/set_model', z.unknown(), () => { setModel(); return {} }), { prepareGeminiReasoning: async () => {} })
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions?.find(option => option.id === nativeReasoning.id)?.options).toEqual(nativeReasoning.options)
    await expect(provider.configure(session.id, nativeReasoning.id, 'high')).rejects.toThrow()
    await provider.configure(session.id, nativeReasoning.id, 'extended')
    expect(setConfig).toHaveBeenCalledWith({ sessionId: session.id, configId: nativeReasoning.id, value: 'extended' })
    expect(setModel).not.toHaveBeenCalled()
  })

  it('sets reasoning on the legacy session and restores the raw model ID for Agent default', async () => {
    const setModel = vi.fn()
    const carbon = 'gemini-4-carbon'
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'carbon', models, modes }))
      .onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), ctx => {
        setModel(ctx.params)
        return {}
      }), { prepareGeminiReasoning: async () => {} })
    provider.setGeminiModels([{ value: carbon, name: 'Gemini 4 Carbon' }])
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    expect(session.configOptions?.some(option => option.id === 'gemini-thinking')).toBe(false)
    const initial = await provider.configure(session.id, '__model', carbon)
    expect(initial.find(option => option.id === 'gemini-thinking')?.currentValue).toBe('default')
    const changed = await provider.configure(session.id, 'gemini-thinking', 'low')
    expect(setModel).toHaveBeenLastCalledWith({ sessionId: session.id, modelId: 'gemini-4-carbon-alto-thinking-low' })
    expect(changed.find(option => option.id === '__model')?.currentValue).toBe(carbon)
    expect(changed.find(option => option.id === 'gemini-thinking')?.currentValue).toBe('low')
    expect(provider.snapshot().configOptions?.find(option => option.id === 'gemini-thinking')?.currentValue).toBe('default')
    await provider.configure(session.id, 'gemini-thinking', 'default')
    expect(setModel).toHaveBeenLastCalledWith({ sessionId: session.id, modelId: carbon })
  })

  it('uses modern setters even when a modern option has the legacy model ID', async () => {
    const setConfig = vi.fn()
    const setLegacyModel = vi.fn()
    const modern = [{ id: '__model', name: 'Model', type: 'select', category: 'model',
      currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }, { value: 'flash', name: 'Flash' }] }] satisfies acp.SessionConfigOption[]
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'modern', configOptions: modern, models, modes }))
      .onRequest('session/set_config_option', ctx => {
        setConfig(ctx.params)
        return { configOptions: [{ ...modern[0]!, currentValue: String(ctx.params.value) }] }
      })
      .onRequest('session/set_model', z.unknown(), () => { setLegacyModel(); return {} }))
    const session = await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    const unadvertised = { value: 'gemini-future-model', name: 'Future Model' }
    provider.setGeminiModels([unadvertised])
    expect(provider.snapshot().configOptions).toEqual(session.configOptions)
    await expect(provider.configure(session.id, '__model', unadvertised.value)).rejects.toThrow('Invalid agent configuration')
    expect(session.configOptions?.[0]?.options).toHaveLength(2)
    await provider.configure(session.id, '__model', 'flash')
    expect(setConfig).toHaveBeenCalledWith({ sessionId: session.id, configId: '__model', value: 'flash' })
    expect(setLegacyModel).not.toHaveBeenCalled()
  })

  it('switches from legacy configuration to an authoritative modern update', async () => {
    let peer!: acp.AgentContext
    const setConfig = vi.fn()
    const modern = [{ id: '__model', name: 'Model', type: 'select', category: 'model',
      currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }] satisfies acp.SessionConfigOption[]
    const { provider, events } = fixture(gemini()
      .onRequest('session/new', ctx => { peer = ctx.client; return { sessionId: 'transition', models, modes } })
      .onRequest('session/set_config_option', ctx => {
        setConfig(ctx.params)
        return { configOptions: [{ ...modern[0]!, currentValue: String(ctx.params.value) }] }
      }))
    await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    await peer.notify('session/update', { sessionId: 'transition', update: {
      sessionUpdate: 'config_option_update', configOptions: modern,
    } })
    await vi.waitFor(() => expect(events.some(event => event.type === 'config.updated')).toBe(true))
    await provider.configure('transition', '__model', 'b')
    expect(setConfig).toHaveBeenCalledWith({ sessionId: 'transition', configId: '__model', value: 'b' })
    await provider.closeSession('transition')
    expect(provider.snapshot().configOptions?.[0]?.currentValue).toBe('b')
    expect(provider.snapshot().configOptions?.[0]?.options).toHaveLength(2)
  })

  it('does not publish a delayed legacy model change after its session closes', async () => {
    let finish!: () => void
    const { provider, events } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'legacy', models, modes }))
      .onRequest('session/set_model', z.unknown(), () => new Promise(resolve => { finish = () => resolve({}) })))
    await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    const change = provider.configure('legacy', '__model', 'gemini-test-flash')
    const rejected = expect(change).rejects.toThrow('session closed')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await provider.closeSession('legacy')
    finish()
    await rejected
    expect(events.some(event => event.type === 'config.updated')).toBe(false)
    expect(provider.snapshot().configOptions?.[0]?.currentValue).toBe('auto')
  })

  it('does not publish a configuration change after its session is closed', async () => {
    let finish!: () => void
    const options = (value: string): acp.SessionConfigOption[] => [{ id: 'model', name: 'Model', type: 'select', category: 'model',
      currentValue: value, options: [{ value: 'auto', name: 'Auto' }, { value: 'flash', name: 'Flash' }] }]
    const { provider, events } = fixture(gemini()
      .onRequest('session/new', () => ({ sessionId: 'session', configOptions: options('auto') }))
      .onRequest('session/set_config_option', () => new Promise(resolve => { finish = () => resolve({ configOptions: options('flash') }) })))
    await provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })
    const change = provider.configure('session', 'model', 'flash')
    const rejected = expect(change).rejects.toThrow('session closed')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await provider.closeSession('session')
    finish()
    await rejected
    expect(events.some(event => event.type === 'config.updated')).toBe(false)
  })

  it.each(['create', 'load'])('gives sign-in guidance when authentication fails during %s', async operation => {
    const { provider } = fixture(gemini()
      .onRequest('session/new', () => { throw acp.RequestError.authRequired() })
      .onRequest('session/load', () => { throw acp.RequestError.authRequired() }))
    const options = { cwd: '/tmp', permissionMode: 'ask' as const }
    await expect(operation === 'create' ? provider.createSession(options) : provider.loadSession('saved', options)).rejects.toThrow(setupHint)
    expect(provider.snapshot().activeSessionIds).toEqual([])
  })

  it('retains protocol failures without presenting them as authentication failures', async () => {
    const { provider } = fixture(gemini().onRequest('session/new', () => { throw acp.RequestError.invalidParams() }))
    await expect(provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })).rejects.toMatchObject({ code: -32602 })
  })

  it('keeps a missing legacy transcript distinct from a native Antigravity connection failure', async () => {
    const { provider } = fixture(gemini().onRequest('session/load', ctx => {
      if (ctx.params.sessionId === 'legacy') throw new acp.RequestError(-32002, 'Unknown session')
      throw new acp.RequestError(-32603, 'Connection timed out')
    }), { command: 'agy' })
    const options = { cwd: '/tmp', permissionMode: 'ask' as const }
    await expect(provider.loadSession('legacy', options)).rejects.toThrow('Alto retains the saved transcript')
    await expect(provider.loadSession('native', options)).rejects.toMatchObject({ code: -32603, message: 'Connection timed out' })
  })

  it('includes setup guidance when the Gemini executable is missing', async () => {
    const provider = new AcpProcessProvider({ id: 'gemini', label: 'Gemini', command: '/missing/alto-gemini-cli', setupHint })
    cleanup.push(() => provider.stop())
    await expect(provider.createSession({ cwd: '/tmp', permissionMode: 'ask' })).rejects.toThrow(setupHint)
    expect(provider.snapshot()).toMatchObject({ status: 'failed', error: expect.stringContaining('ENOENT') })
  })
})

it('uses standard ACP configuration before legacy model and mode catalogs, including an explicit empty list', () => {
  const response = { models, modes, configOptions: [{ id: 'model', name: 'Model', type: 'select' as const, category: 'model',
    currentValue: 'new', options: [{ value: 'new', name: 'New model' }] }] }
  expect(configOptions(response)).toEqual([{ id: 'model', name: 'Model', category: 'model', currentValue: 'new',
    options: [{ value: 'new', name: 'New model' }] }])
  expect(configOptions({ ...response, configOptions: [] })).toEqual([])
})

it('projects legacy model and mode catalogs without inventing reasoning options', () => {
  expect(configOptions({ models, modes })).toEqual([
    { id: '__model', name: 'Model', category: 'model', currentValue: 'auto', options: [
      { value: 'auto', name: 'Auto', description: 'Let Gemini choose' }, { value: 'gemini-test-flash', name: 'Flash' },
    ] },
    { id: '__mode', name: 'Mode', category: 'mode', currentValue: 'default', options: [
      { value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' },
    ] },
  ])
})
