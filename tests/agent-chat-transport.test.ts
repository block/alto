import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import agentChatsPlugin from '../program/plugins/agent-chats.js'
import { agentChatStateKey, type AgentChat } from '../program/plugins/agent-chats-api.js'
import orchestratorPlugin from '../program/plugins/orchestrator.js'
import type { OrchestratorSnapshot } from '../program/plugins/orchestrator-api.js'
import type { AgentProvider } from '../src/server/services/agent-registry.js'
import { agentRegistryPlugin } from '../src/server/services/agent-registry.js'
import { CodexService } from '../src/server/services/codex-service.js'
import { clientExtensionRegistryPlugin } from '../src/server/services/client-extension-registry.js'
import { WebGateway } from '../src/server/services/web-gateway.js'
import { turnProgramPlugin } from '../src/server/services/turn-program.js'
import type { HarnessEvent, JsonValue, ThreadHistoryPage } from '../src/shared/protocol.js'

/** Reads a state value from a full or partial update, including a replacement patch. */
function updatedValue(event: HarnessEvent, name: string): JsonValue | undefined {
  if (event.type !== 'extensions.updated') return undefined
  if (Object.hasOwn(event.payload, name)) return event.payload[name]
  const patch = event.patches?.[name]
  return patch && 'r' in patch ? patch.r : undefined
}

function updatesName(event: HarnessEvent, name: string): boolean {
  return event.type === 'extensions.updated'
    && (Object.hasOwn(event.payload, name) || Object.hasOwn(event.patches ?? {}, name))
}

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture(idle?: { mounted: string[]; close: (sessionId: string) => Promise<void> }) {
  const root = await mkdtemp(path.join(tmpdir(), 'alto-agent-transport-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  const registry = await ctx.plugin(clientExtensionRegistryPlugin)
  cleanup.push(() => registry.dispose())
  const agents = await ctx.plugin(agentRegistryPlugin)
  cleanup.push(() => agents.dispose())
  const turns = await ctx.plugin(turnProgramPlugin)
  cleanup.push(() => turns.dispose())
  ctx.provide('program', {
    projectRoot: root, isActivating: () => false, commandRevision: () => 1,
    setClientActivator: () => () => {}, snapshot: () => ({ revision: 1 }),
  } as unknown as Context['program'])
  ctx.provide('projects', { snapshot: () => ({ projects: [] }) } as unknown as Context['projects'])
  ctx.provide('ui', { snapshot: () => ({}), register: () => ({}) } as unknown as Context['ui'])
  const createCodexProcess = vi.fn(() => {
    throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
  })
  const codex = new CodexService(ctx, { projectRoot: root, createProcess: createCodexProcess })
  ctx.provide('codex', codex)
  cleanup.push(async () => {
    await codex.stop()
    expect(createCodexProcess, 'ACP conversations must not start Codex').not.toHaveBeenCalled()
  })
  ctx.provide('tools', {} as Context['tools'])
  if (idle) ctx.provide('workspaceHistory', {
    tabs: () => [{ id: 'background', title: 'Background', active: false,
      panes: idle.mounted.map(threadId => ({ id: threadId, kind: 'chat', threadId })) }],
    conversations: () => [],
  })
  const steer = vi.fn(async () => 'injected' as const)
  let attached = true
  const provider: AgentProvider = {
    snapshot: () => ({ id: 'claude', label: 'Claude', protocol: 'acp', status: 'ready', activeSessionIds: attached ? ['session'] : [],
      capabilities: { images: false, resources: false, mcpServers: true, sessionHistory: true, sessionModes: false, steering: true } }),
    createSession: async () => ({ id: 'session', providerId: 'claude', cwd: root, createdAt: new Date().toISOString() }),
    prompt: async () => ({ id: 'turn', providerId: 'claude', sessionId: 'session', startedAt: new Date().toISOString() }),
    cancel: async () => {},
    steer,
    closeSession: async id => { await idle?.close(id); attached = false },
    ...(idle ? { canReleaseSession: () => attached } : {}),
    subscribe: () => () => {},
    stop: async () => {},
  }
  const registration = ctx.agents.register(ctx, provider)
  cleanup.push(() => registration.dispose())
  const chats = await ctx.plugin(agentChatsPlugin)
  cleanup.push(() => chats.dispose())
  const orchestrator = await ctx.plugin(orchestratorPlugin)
  cleanup.push(() => orchestrator.dispose())
  const gateway = new WebGateway(ctx, { projectRoot: root, controlSecret: 'test-secret', port: 0, development: false })
  cleanup.push(await gateway.start())
  const origin = `http://127.0.0.1:${gateway.port}`
  const bootstrap = await fetch(`${origin}/__cordis/session`, { headers: { Authorization: 'Bearer test-secret' } })
  const { protocol } = await bootstrap.json() as { protocol: string }
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws', protocol, { origin })
  cleanup.push(() => { socket.terminate() })
  const events: HarnessEvent[] = []
  let bytes = 0
  socket.on('message', (data) => { bytes += data.toString().length; events.push(JSON.parse(data.toString()) as HarnessEvent) })
  await once(socket, 'open')
  await vi.waitFor(() => expect(events.some((event) => event.type === 'snapshot')).toBe(true))
  let commandId = 0
  const call = async (method: string, payload: JsonValue): Promise<unknown> => {
    const requestId = `test-${++commandId}`
    socket.send(JSON.stringify({ type: 'extension.call', requestId, programRevision: 1, payload: { method, payload } }))
    const result = await vi.waitFor(() => {
      const event = events.find((event) => event.type === 'command.result' && event.requestId === requestId)
      expect(event?.type).toBe('command.result')
      return event as Extract<HarnessEvent, { type: 'command.result' }>
    })
    expect(result.error).toBeUndefined()
    return result.payload
  }
  return { ctx, root, socket, events, steer, call, origin, protocol, bytes: () => bytes }
}

it('publishes the accepted ACP prompt before acknowledging Send over the socket', async () => {
  const f = await fixture()
  const chat = await f.ctx.agentChats.create('claude', process.cwd(), 'ask')
  const id = chat.summary.id
  await f.call('agent-chats.open', { id })
  const offset = f.events.length
  await f.call('agent-chats.send', { id, input: [{ type: 'text', text: 'Hello' }], permissionMode: 'ask' })
  const after = f.events.slice(offset)
  const update = after.findIndex(event => updatesName(event, agentChatStateKey(id)))
  expect(update).toBeGreaterThanOrEqual(0)
  expect(update).toBeLessThan(after.findIndex(event => event.type === 'command.result'))
  expect(f.ctx.clientExtensions.snapshot()[agentChatStateKey(id)]).toMatchObject({ activities: [{ content: 'Hello' }] })
})

it('drops a closed tab’s idle transcript from reconnect snapshots and republishes it when reopened', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  cleanup.push(() => { vi.useRealTimers() })
  const idle = { mounted: [] as string[], close: vi.fn(async () => {}) }
  const f = await fixture(idle)
  const chat = await f.ctx.agentChats.create('claude', process.cwd(), 'ask')
  const id = chat.summary.id
  const name = agentChatStateKey(id)
  chat.activities.push({ id: 'saved', kind: 'user', title: 'You', content: 'Saved', timestamp: '' })
  await f.call('agent-chats.open', { id })
  idle.mounted.push(id)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(idle.close).not.toHaveBeenCalled()
  idle.mounted.pop()
  await vi.advanceTimersByTimeAsync(179_000)
  expect(idle.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(idle.close).toHaveBeenCalledExactlyOnceWith('session')
  expect(f.ctx.clientExtensions.snapshot()[name]).toBeUndefined()
  const second = new WebSocket(f.socket.url, f.protocol, { origin: f.origin })
  cleanup.push(() => { second.terminate() })
  const [data] = await once(second, 'message')
  const initial = JSON.parse(data.toString()) as Extract<HarnessEvent, { type: 'snapshot' }>
  expect(initial.payload.extensions[name]).toBeUndefined()
  expect(initial.payload.extensions['agent-chats']).toMatchObject({ threads: [{ id }] })
  const updates: HarnessEvent[] = []
  second.on('message', data => updates.push(JSON.parse(data.toString()) as HarnessEvent))
  second.send(JSON.stringify({ type: 'extension.call', requestId: 'reopen', programRevision: 1,
    payload: { method: 'agent-chats.open', payload: { id } } }))
  await vi.waitFor(() => expect(updates.some(event => updatesName(event, name))).toBe(true))
  expect(f.ctx.clientExtensions.snapshot()[name]).toMatchObject({ activities: [{ content: 'Saved' }] })
  // Reading the saved transcript did not start a worker. It must still be
  // removable from future snapshots once this pane has gone away.
  idle.mounted.push(id)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(f.ctx.clientExtensions.snapshot()[name]).toBeDefined()
  idle.mounted.pop()
  await vi.advanceTimersByTimeAsync(180_000)
  expect(f.ctx.clientExtensions.snapshot()[name]).toBeUndefined()
  expect(idle.close).toHaveBeenCalledOnce()
})

it('sends only changed extension keys during bursts with large saved chat histories', async () => {
  const f = await fixture()
  const saved = f.ctx.clientExtensions.registerState(f.ctx, 'saved-chat-history', 'x'.repeat(1_903_222))
  const progress = f.ctx.clientExtensions.registerState(f.ctx, 'test-progress', 0)
  cleanup.push(() => saved.dispose(), () => progress.dispose())
  await vi.waitFor(() => expect(f.events.some((event) => (
    updatedValue(event, 'test-progress') === 0
  ))).toBe(true))
  const before = f.bytes()
  const eventOffset = f.events.length
  // This burst previously retransmitted 1.9 MB eight times, exceeding the
  // gateway's socket buffer limit and disconnecting every open chat pane.
  for (let index = 1; index <= 8; index += 1) progress.update(index)
  await vi.waitFor(() => expect(f.events.some((event) => (
    updatedValue(event, 'test-progress') === 8
  ))).toBe(true))
  expect(f.socket.readyState).toBe(WebSocket.OPEN)
  expect(f.bytes() - before).toBeLessThan(2_000)
  const updates = f.events.slice(eventOffset)
    .filter((event) => updatesName(event, 'test-progress'))
  expect(updates).toHaveLength(8)
  expect(updates.every((event) => event.type === 'extensions.updated' && event.partial
    && Object.keys({ ...event.payload, ...event.patches }).join() === 'test-progress')).toBe(true)

  progress.update(null)
  await vi.waitFor(() => expect(f.events.some((event) => (
    event.type === 'extensions.updated' && event.partial && updatedValue(event, 'test-progress') === null
  ))).toBe(true))
  await progress.dispose()
  await vi.waitFor(() => expect(f.events.some((event) => (
    event.type === 'extensions.updated' && event.partial && event.removed?.includes('test-progress')
  ))).toBe(true))
  const replacement = f.ctx.clientExtensions.registerState(f.ctx, 'test-progress', 'replacement')
  cleanup.push(() => replacement.dispose())
  await vi.waitFor(() => expect(f.events.some((event) => (
    event.type === 'extensions.updated' && event.partial && event.payload['test-progress'] === 'replacement'
  ))).toBe(true))

  const second = new WebSocket(f.socket.url, f.protocol, { origin: f.origin })
  cleanup.push(() => { second.terminate() })
  const [data] = await once(second, 'message')
  const initial = JSON.parse(data.toString()) as Extract<HarnessEvent, { type: 'snapshot' }>
  expect(initial.type).toBe('snapshot')
  expect((initial.payload.extensions['saved-chat-history'] as string).length).toBe(1_903_222)
  expect(initial.payload.extensions['test-progress']).toBe('replacement')
  expect(f.socket.readyState).toBe(WebSocket.OPEN)
})

it('keeps the harness connected while many subagents publish large transcripts', async () => {
  const f = await fixture()
  const chat = await f.ctx.agentChats.create('claude', process.cwd(), 'ask')
  const base = { providerId: 'claude', sessionId: 'session', turnId: 'turn', occurredAt: new Date().toISOString() }
  f.ctx.agentChats.event({ ...base, type: 'turn.started' })
  const output = 'Subagent output. '.repeat(20_000)
  for (let index = 0; index < 21; index += 1) {
    const taskId = `child-${index}`
    f.ctx.agentChats.event({ ...base, type: 'task.started', taskId, parentSessionId: 'session', title: `Agent ${index}`, prompt: '', taskKind: 'subagent', canStop: true })
    f.ctx.agentChats.event({ ...base, sessionId: taskId, type: 'message.delta', role: 'agent', content: { type: 'text', text: output } })
  }
  await vi.waitFor(() => expect(f.ctx.clientExtensions.snapshot()[agentChatStateKey(chat.summary.id)]).toBeDefined())
  // Unrelated UI state must not amplify child history into a disconnect burst.
  const progress = f.ctx.clientExtensions.registerState(f.ctx, 'test-progress', 0)
  for (let index = 1; index <= 3; index += 1) progress.update(index)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(f.socket.readyState, 'The harness dropped the socket during the subagent update burst').toBe(WebSocket.OPEN)
  await vi.waitFor(() => expect(f.events.some((event) => updatedValue(event, 'test-progress') === 3)).toBe(true))
  expect(f.socket.readyState).toBe(WebSocket.OPEN)
  expect(f.bytes()).toBeLessThan(8 * 1024 * 1024)
  const state = f.ctx.clientExtensions.snapshot()[agentChatStateKey(chat.summary.id)] as Record<string, JsonValue>
  expect(state.turn).toBe('running')
  expect((state.children as JsonValue[])).toHaveLength(21)
  const tasks = f.ctx.clientExtensions.snapshot().orchestrator as unknown as OrchestratorSnapshot
  expect(tasks.tasks).toHaveLength(21)
  expect(tasks.tasks.every((task) => task.status === 'working' && task.result.length <= 16_000)).toBe(true)
  await f.call('agent-chats.open', { id: chat.summary.id })
  const opened = f.ctx.clientExtensions.snapshot()[agentChatStateKey(chat.summary.id)] as unknown as AgentChat
  expect(opened.children?.every((child) => child.activities.length === 0 && child.task.result.length <= 16_000)).toBe(true)
  expect(await f.call('agent-chats.steer', { id: chat.summary.id, input: [{ type: 'text', text: 'Focus on the remaining work' }] })).toEqual({ ok: true })
  expect(f.steer).toHaveBeenCalledWith('session', [{ type: 'text', text: 'Focus on the remaining work' }], { additionalContext: {} })
  const steered = f.ctx.clientExtensions.snapshot()[agentChatStateKey(chat.summary.id)] as unknown as AgentChat
  expect(steered.turn).toBe('running')
  expect(steered.children?.every((child) => child.activities.length === 0)).toBe(true)
  const history = await f.call('orchestrator.open', { parentThreadId: chat.summary.id, id: chat.children![0]!.task.id }) as ThreadHistoryPage
  expect(history.messages.at(-1)?.text).toBe(output)
  expect(f.socket.readyState).toBe(WebSocket.OPEN)
  await f.ctx.agentChats.rename(chat.summary.id, 'Large chat')
  const saved = JSON.parse(await readFile(path.join(f.root, '.codex-cordis', 'agent-chats', `${chat.summary.id}.json`), 'utf8')) as AgentChat
  expect(saved.children?.[0]?.activities.at(-1)?.content).toBe(output)
  expect(saved.children?.[0]?.task.result).toBe(output)
})

it('streams small transcript patches and reconnects with the complete history', async () => {
  const f = await fixture()
  const chat = await f.ctx.agentChats.create('claude', process.cwd(), 'ask')
  chat.activities = Array.from({ length: 200 }, (_, index) => ({ id: `saved-${index}`, kind: 'agent',
    title: 'Assistant', content: `Saved answer ${index}. `.repeat(100), status: 'completed', timestamp: '12:00' }))
  const base = { providerId: 'claude', sessionId: 'session', turnId: 'turn', occurredAt: new Date().toISOString() }
  f.ctx.agentChats.event({ ...base, type: 'turn.started' })
  f.ctx.agentChats.event({ ...base, type: 'message.delta', role: 'agent', content: { type: 'text', text: 'Hello' } })
  const name = agentChatStateKey(chat.summary.id)
  await vi.waitFor(() => expect(f.events.some((event) => updatesName(event, name))).toBe(true))
  const offset = f.events.length
  f.ctx.agentChats.event({ ...base, type: 'message.delta', role: 'agent', content: { type: 'text', text: ', world' } })
  await vi.waitFor(() => expect(f.events.slice(offset).some((event) => (
    event.type === 'extensions.updated' && event.patches?.[name] !== undefined
  ))).toBe(true))
  const update = f.events.slice(offset).find((event) => event.type === 'extensions.updated' && event.patches?.[name])
  expect(JSON.stringify(update).length).toBeLessThan(1_000)
  const second = new WebSocket(f.socket.url, f.protocol, { origin: f.origin })
  cleanup.push(() => { second.terminate() })
  const [data] = await once(second, 'message')
  const initial = JSON.parse(data.toString()) as Extract<HarnessEvent, { type: 'snapshot' }>
  const restored = initial.payload.extensions[name] as unknown as AgentChat
  expect(restored.activities).toHaveLength(201)
  expect(restored.activities[0]?.content).toBe(chat.activities[0]?.content)
  expect(restored.activities.at(-1)?.content).toBe('Hello, world')
  expect(restored).toEqual(f.ctx.clientExtensions.snapshot()[name])
})
