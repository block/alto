import { claudeSystemContext, claudeContextMeta, contextUpdates, type AgentContext } from './acp-context.js'
import { promptBlock, updateContent, configOptions, mergeToolCall, toolCallFields, type AcpToolCall } from './acp-format.js'
import { GEMINI_REASONING_ID, geminiReasoningAlias, geminiReasoningOption, parseGeminiReasoningAlias } from './gemini-reasoning-options.js'
import { ensureGeminiReasoningAliases } from './gemini-reasoning-settings.js'
import { fetchGeminiChatModels } from './gemini-model-catalog.js'
import { prepareAntigravityLaunch } from './gemini-antigravity.js'
import { assertNonGeminiSelection, withoutGeminiModels } from './gemini-route-policy.js'
import { initialAgentConfig, legacyAgentConfig, legacyGeminiCliConfig, resolveDraftConfigValue } from './agent-model-options.js'
import { AGENT_INITIATED_TURN_PREFIX } from './agent-chats-api.js'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { CHILD_UPDATE, childCapabilities, childNotification, supportsChildren, withChildUpdates, type ChildNotification } from './acp-extensions.js'
import type { Context } from 'cordis'
import type {
  AgentEvent,
  AgentEventListener,
  AgentMcpServer,
  AgentPromptPart,
  AgentProvider,
  AgentProviderCapabilities,
  AgentProviderSnapshot,
  AgentSession,
  AgentSessionOptions,
  AgentTurn,
  HarnessPlugin,
} from '../../src/server/plugin-api.js'
import type { AgentConfigOption, AgentPromptOptions, AgentSessionPage } from '../../src/server/services/agent-registry.js'
import {
  isRecord,
  errorMessage,
  type PermissionMode,
} from '../../src/shared/protocol.js'

export interface AcpOpenedConnection {
  connection: acp.ClientConnection
  authenticateWithGeminiKey?: boolean
  close(): void | Promise<void>
}

export type AcpConnectionFactory = (
  app: acp.ClientApp,
) => AcpOpenedConnection | Promise<AcpOpenedConnection>

export interface AcpProcessProviderOptions {
  id: string
  label: string
  command?: string
  /** A package whose declared executable replaces `command`, resolved from the app's install. */
  module?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  setupHint?: string
  /** Draft choices until the agent returns its authoritative session configuration. */
  initialConfig?: AgentConfigOption[]
  clientVersion?: string
  openConnection?: AcpConnectionFactory
  loadGeminiModels?: () => Promise<AgentConfigOption['options']>
  prepareGeminiReasoning?: () => Promise<void>
}

interface AcpSessionRecord extends AgentSession {
  options: AgentSessionOptions
  context: AgentContext
  legacyConfig: boolean
}

interface AcpProviderConfig {
  id?: string
  label?: string
  command?: string
  module?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  setupHint?: string
  initialConfig?: AgentConfigOption[]
}

function now(): string {
  return new Date().toISOString()
}

function toolKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}:${toolCallId}`
}

function headers(values: Record<string, string> | undefined): acp.HttpHeader[] {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }))
}

function environment(values: Record<string, string> | undefined): acp.EnvVariable[] {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }))
}

function mcpServer(server: AgentMcpServer): acp.McpServer {
  if (server.type === 'stdio') {
    return {
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      env: environment(server.env),
    }
  }
  return {
    type: server.type,
    name: server.name,
    url: server.url,
    headers: headers(server.headers),
  }
}

function moduleBin(moduleName: string): string {
  try {
    const require = createRequire(import.meta.url)
    const packagePath = require.resolve(`${moduleName}/package.json`)
    const manifest = JSON.parse(readFileSync(packagePath, 'utf8')) as { bin?: string | Record<string, string> }
    const executable = typeof manifest.bin === 'string'
      ? manifest.bin
      : manifest.bin?.[moduleName.split('/').pop() ?? ''] ?? Object.values(manifest.bin ?? {})[0]
    if (!executable) throw new Error(`${moduleName} does not declare an executable`)
    return path.resolve(path.dirname(packagePath), executable)
  } catch (error) {
    throw new Error(`Cannot load ${moduleName}; run npm ci in the Alto checkout`, { cause: error })
  }
}

function commandFor(options: AcpProcessProviderOptions): { command: string; args: string[] } {
  if (!options.module) return { command: options.command ?? 'claude-agent-acp', args: options.args ?? [] }
  return { command: process.execPath, args: [moduleBin(options.module), ...(options.args ?? [])] }
}

function usesAntigravity(options: Pick<AcpProviderConfig, 'id' | 'command' | 'module'>): boolean {
  return (options.id === 'gemini' || options.id === 'gemini-vertex') && !options.module
    && /^agy(?:\.exe)?$/i.test(path.basename(options.command?.trim() ?? ''))
}

function usesLegacyGeminiCli(options: Pick<AcpProviderConfig, 'id' | 'command' | 'module'>): boolean {
  return options.id === 'gemini' && (options.module ? options.module === '@google/gemini-cli'
    : /^gemini(?:\.exe)?$/i.test(path.basename(options.command?.trim() ?? '')))
}

function supportsAgentAuth(initialized: acp.InitializeResponse | undefined, id: string): boolean {
  return initialized?.authMethods?.some(method => method.id === id && !('type' in method && method.type === 'terminal')) === true
}

async function spawnConnection(
  options: AcpProcessProviderOptions,
  app: acp.ClientApp,
  onStderr: (text: string) => void,
): Promise<AcpOpenedConnection> {
  const invocation = commandFor(options)
  const inheritedEnv = { ...process.env, ...options.env }
  const launch = usesAntigravity(options)
    ? await prepareAntigravityLaunch(invocation.command, inheritedEnv, options.id === 'gemini-vertex' ? 'agent-platform' : undefined)
    : undefined
  const command = launch?.command ?? invocation.command
  const env = launch?.env ?? inheritedEnv
  // Inside Electron, execPath is the app binary. Without this flag each agent
  // spawn would launch another full Alto instance instead of a Node process.
  if (process.versions.electron && command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
  const child: ChildProcessWithoutNullStreams = spawn(command, invocation.args, {
    cwd: options.cwd ?? process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => onStderr(chunk))

  const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>
  const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  const connection = app.connect(withChildUpdates(acp.ndJsonStream(writable, readable)))
  child.once('error', (error) => {
    onStderr(errorMessage(error))
    connection.close(error)
  })
  return {
    connection,
    ...(launch?.authenticateWithGeminiKey ? { authenticateWithGeminiKey: true } : {}),
    close: () => {
      connection.close()
      if (!child.killed) child.kill('SIGTERM')
    },
  }
}

/**
 * Stable ACP v1 transport for one agent executable. The process is started on
 * the first session rather than when the plugin is loaded, so a missing
 * optional adapter does not affect Alto's native Codex startup path.
 */
export class AcpProcessProvider implements AgentProvider {
  private status: AgentProviderSnapshot['status'] = 'stopped'
  private error: string | undefined
  private version: string | undefined
  private capabilities: AgentProviderCapabilities = {
    images: false,
    resources: true,
    mcpServers: false,
    sessionHistory: false,
    sessionModes: false,
    interruptSteering: true,
  }
  private sessions = new Map<string, AcpSessionRecord>()
  private readonly replayUpdates = new Map<string, acp.SessionNotification[]>()
  private knownConfig: Pick<AcpSessionRecord, 'configOptions' | 'legacyConfig'> | undefined
  private geminiModels: AgentConfigOption['options'] = []
  private catalogRequest: Promise<void> | undefined
  private geminiReasoningProblem: string | undefined
  private geminiConfigRequests = new Map<string, Promise<AgentConfigOption[]>>()
  private children = new Map<string, { root: string; parent: string; canStop: boolean; kind: 'subagent' | 'background'; terminal: boolean; permissionMode: PermissionMode; turnId?: string }>()
  private activeTurns = new Map<string, string>()
  // Claude continues on its own after a background task finishes. That work
  // arrives outside session/prompt and gets its own turn instead of joining
  // the completed one.
  private agentTurns = new Map<string, string>()
  private replaying = new Set<string>()
  private completions = new Map<string, Promise<void>>()
  private toolCalls = new Map<string, AcpToolCall>()
  private toolTurns = new Map<string, string>()
  private listeners = new Set<AgentEventListener>()
  private opened: AcpOpenedConnection | undefined
  private readonly authenticating = new WeakMap<acp.ClientConnection, Promise<unknown>>()
  private startPromise: Promise<void> | undefined
  private interruptStart: ((error: Error) => void) | undefined
  private readonly closing = new WeakSet<AcpSessionRecord>()
  private readonly configuring = new WeakMap<AcpSessionRecord, number>()
  private stopping = false
  private lifecycle = 0
  private stderrTail = ''
  private pendingPermissions = new Map<string, {
    sessionId: string
    toolCallId: string
    options: acp.PermissionOption[]
    resolve: (response: acp.RequestPermissionResponse) => void
  }>()

  private pendingInputs = new Map<string, {
    sessionId: string
    schema: Record<string, unknown>
    resolve: (response: acp.CreateElicitationResponse) => void
  }>()

  constructor(private readonly options: AcpProcessProviderOptions) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.id)) {
      throw new Error(`invalid ACP provider id: ${options.id}`)
    }
  }

  snapshot(): AgentProviderSnapshot {
    const problem = this.error ?? this.geminiReasoningProblem
    return {
      id: this.options.id,
      label: this.options.label,
      protocol: 'acp',
      status: this.status,
      capabilities: structuredClone(this.capabilities),
      activeSessionIds: [...this.sessions.keys()],
      configOptions: this.offeredConfig(this.knownConfig),
      ...(this.version ? { version: this.version } : {}),
      ...(problem ? { error: problem } : {}),
    }
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    if (!path.isAbsolute(options.cwd)) throw new Error('ACP session cwd must be absolute')
    for (const directory of options.additionalDirectories ?? []) {
      if (!path.isAbsolute(directory)) throw new Error('ACP additional directories must be absolute')
    }
    await Promise.all([this.ensureStarted(), this.refreshGeminiModels()])
    const lifecycle = this.lifecycle
    const connection = this.connection()
    const context = this.options.id === 'claude' ? claudeSystemContext(options.additionalContext) : {}
    const response = await this.withSessionAuth(connection, () => connection.agent.request(acp.methods.agent.session.new, {
      cwd: options.cwd,
      ...(Object.keys(context).length ? { _meta: claudeContextMeta(context) } : {}),
      mcpServers: (options.mcpServers ?? []).map(mcpServer),
      ...(options.additionalDirectories?.length
        ? { additionalDirectories: [...options.additionalDirectories] }
        : {}),
    }))
    if (lifecycle !== this.lifecycle || this.stopping || connection.signal.aborted) throw new Error('ACP provider stopped while creating the session')
    const session: AcpSessionRecord = {
      id: response.sessionId,
      providerId: this.options.id,
      cwd: options.cwd,
      createdAt: now(),
      options: structuredClone(options),
      context,
      configOptions: configOptions(response),
      legacyConfig: response.configOptions == null,
    }
    if (response.modes) this.capabilities.sessionModes = true
    this.sessions.set(session.id, session)
    this.rememberConfig(session)
    this.emit({
      type: 'session.created',
      providerId: this.options.id,
      sessionId: session.id,
      cwd: session.cwd,
      occurredAt: session.createdAt,
    })
    return { ...structuredClone(session), configOptions: this.offeredConfig(session) }
  }

  /** Start the agent process before the first session so startup overlaps with typing. */
  async warm(): Promise<void> {
    await this.ensureStarted()
  }

  async prompt(sessionId: string, input: AgentPromptPart[], options?: AgentPromptOptions): Promise<AgentTurn> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`unknown ${this.options.label} session: ${sessionId}`)
    if (this.options.id === 'pi') assertNonGeminiSelection(session.configOptions ?? [])
    if (this.activeTurns.has(sessionId)) {
      throw new Error(`${this.options.label} session ${sessionId} already has an active turn`)
    }
    if (input.length === 0) throw new Error('ACP prompt needs at least one content block')
    if (input.some((part) => part.type === 'image') && !this.capabilities.images) {
      throw new Error(`${this.options.label} did not advertise image prompt support`)
    }

    const turn: AgentTurn = {
      id: randomUUID(),
      providerId: this.options.id,
      sessionId,
      startedAt: now(),
    }
    // The prompt follows any work the agent started on its own.
    this.finishAgentTurn(sessionId, 'end_turn')
    this.activeTurns.set(sessionId, turn.id)
    this.emit({
      type: 'turn.started',
      providerId: this.options.id,
      sessionId,
      turnId: turn.id,
      occurredAt: turn.startedAt,
    })

    const context = options?.additionalContext
    const prompt = context ? [...contextUpdates(session.context, context), ...input] : input
    if (context) session.context = structuredClone(context)
    const lifecycle = this.lifecycle
    const completion = this.connection().agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: prompt.map(promptBlock),
    }).then((response) => {
      if (lifecycle !== this.lifecycle || this.activeTurns.get(sessionId) !== turn.id) return
      if (response.stopReason === 'cancelled') session.context = {}
      this.activeTurns.delete(sessionId)
      this.cancelPermissions(sessionId)
      this.emit({
        type: 'turn.completed',
        providerId: this.options.id,
        sessionId,
        turnId: turn.id,
        stopReason: response.stopReason,
        occurredAt: now(),
      })
    }, (error: unknown) => {
      session.context = {}
      if (lifecycle !== this.lifecycle || this.activeTurns.get(sessionId) !== turn.id) return
      this.activeTurns.delete(sessionId)
      this.cancelPermissions(sessionId)
      this.finishChildren(sessionId, 'failed')
      const missing = this.missingWorker(error)
      this.emit({
        type: 'turn.failed',
        providerId: this.options.id,
        sessionId,
        turnId: turn.id,
        message: missing
          ? `The ${this.options.label} session disconnected. Send again to resume this chat.`
          : errorMessage(this.options.id === 'gemini-vertex' ? this.sessionError(error) : error),
        occurredAt: now(),
      })
      // Never replay a prompt. The next explicit send gets a fresh worker.
      if (missing) this.forgetSession(session)
    }).finally(() => {
      if (this.activeTurns.get(sessionId) === turn.id) this.activeTurns.delete(sessionId)
    })

    this.completions.set(sessionId, completion)
    return turn
  }

  async steer(sessionId: string, input: AgentPromptPart[], options?: AgentPromptOptions): Promise<'injected' | 'promptRequired'> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('Unknown ACP session')
    if (this.options.id === 'pi') assertNonGeminiSelection(session.configOptions ?? [])
    if (!input.length) throw new Error('Write a message first')
    if (input.some((part) => part.type === 'image') && !this.capabilities.images) throw new Error('This agent does not support images')
    if (!this.capabilities.steering) {
      if (this.activeTurns.has(sessionId) || this.agentTurns.has(sessionId)) {
        const completion = this.completions.get(sessionId)
        await this.cancel(sessionId)
        await completion
      }
      return 'promptRequired'
    }
    if (!this.activeTurns.has(sessionId)) return 'promptRequired'
    const context = options?.additionalContext
    const previous = session.context
    const prompt = context ? [...contextUpdates(previous, context), ...input] : input
    const result = await this.connection().agent.request<{ outcome: string }>('_session/steering', {
      sessionId, prompt: prompt.map(promptBlock), _meta: { steering: { idleBehavior: 'promptRequired' } },
    })
    if (result.outcome !== 'injected' && result.outcome !== 'promptRequired') throw new Error('Unexpected steering response')
    if (result.outcome === 'promptRequired') await this.completions.get(sessionId)
    // A compaction arriving during the request must still force a refresh.
    else if (context && session.context === previous) session.context = structuredClone(context)
    return result.outcome
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const child = this.children.get(taskId)
    if (!child || child.root !== sessionId || child.terminal) throw new Error('This task is no longer running')
    if (!child.canStop) throw new Error('Claude cannot stop this child separately. Stop the parent turn to stop its agents.')
    if (child.kind === 'background') {
      const result = await this.connection().agent.request<{ stopped: boolean }>('_session/async_task/stop', { sessionId, asyncTaskId: taskId })
      if (!result.stopped) throw new Error('The agent could not stop this task')
    } else await this.connection().agent.notify(acp.methods.agent.session.cancel, { sessionId: taskId })
  }

  private rootSession(sessionId: string): string { return this.children.get(sessionId)?.root ?? sessionId }

  private sessionTurn(sessionId: string): string | undefined {
    return this.children.get(sessionId)?.turnId ?? this.activeTurns.get(sessionId) ?? this.agentTurns.get(sessionId)
  }

  private startAgentTurn(sessionId: string): string {
    const turnId = `${AGENT_INITIATED_TURN_PREFIX}${randomUUID()}`
    this.agentTurns.set(sessionId, turnId)
    this.emit({ type: 'turn.started', providerId: this.options.id, sessionId, turnId, occurredAt: now() })
    return turnId
  }

  private finishAgentTurn(sessionId: string, stopReason: string): void {
    const turnId = this.agentTurns.get(sessionId)
    if (!turnId) return
    this.agentTurns.delete(sessionId)
    this.emit({ type: 'turn.completed', providerId: this.options.id, sessionId, turnId, stopReason, occurredAt: now() })
  }

  private finishChildren(sessionId: string, status: 'failed' | 'stopped'): void {
    for (const [taskId, child] of this.children) {
      if (child.root !== sessionId || child.terminal) continue
      child.terminal = true
      this.cancelPermissions(taskId)
      this.emit({ type: 'task.updated', providerId: this.options.id, sessionId, taskId, status, occurredAt: now() })
    }
  }

  private acceptChild(notification: ChildNotification): void {
    if (!this.capabilities.subagents) return
    const root = this.rootSession(notification.sessionId)
    if (!this.sessions.has(root)) return
    const update = notification.update
    const taskId = 'subagentSessionId' in update ? update.subagentSessionId : update.asyncTaskId
    const base = { providerId: this.options.id, sessionId: root, taskId, occurredAt: now() }
    if (update.sessionUpdate === 'subagent_spawned' || update.sessionUpdate === 'async_task_spawned') {
      if (this.sessions.has(taskId) || this.children.has(taskId)) return
      const kind = update.sessionUpdate === 'subagent_spawned' ? 'subagent' : 'background'
      const canStop = update.sessionUpdate === 'subagent_spawned' ? update.capabilities.cancel === true : update.canStop
      const turnId = this.children.get(notification.sessionId)?.turnId ?? this.activeTurns.get(root) ?? this.agentTurns.get(root)
      this.children.set(taskId, { root, parent: notification.sessionId, canStop, kind, terminal: false,
        permissionMode: this.children.get(notification.sessionId)?.permissionMode ?? this.sessions.get(root)!.options.permissionMode,
        ...(turnId ? { turnId } : {}) })
      this.emit({ ...base, type: 'task.started', ...(turnId ? { turnId } : {}), parentSessionId: notification.sessionId, title: update.name,
        prompt: update.sessionUpdate === 'subagent_spawned' ? update.task : update.description, canStop, taskKind: kind })
      return
    }
    const child = this.children.get(taskId)
    if (!child || child.parent !== notification.sessionId || child.terminal) return
    const status = 'state' in update ? update.state === 'completed' ? 'done'
      : update.state === 'failed' || update.state === 'disconnected' ? 'failed'
        : update.state === 'cancelled' || update.state === 'stopped' ? 'stopped'
          : update.state === 'paused' ? 'waiting' : 'working' : undefined
    if (status && ['done', 'failed', 'stopped'].includes(status)) { child.terminal = true; this.cancelPermissions(taskId) }
    this.emit({ ...base, type: 'task.updated', ...(status ? { status } : {}),
      ...('summary' in update && update.summary ? { summary: update.summary } : {}) })
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.sessions.has(sessionId)) throw new Error(`unknown ${this.options.label} session: ${sessionId}`)
    if (!this.activeTurns.has(sessionId)) {
      if (this.agentTurns.has(sessionId)) {
        this.cancelPermissions(sessionId)
        await this.connection().agent.notify(acp.methods.agent.session.cancel, { sessionId })
        this.finishAgentTurn(sessionId, 'cancelled')
      }
      const children = [...this.children].filter(([, child]) => child.root === sessionId && !child.terminal)
      if (children.some(([, child]) => !child.canStop)) throw new Error('Claude cannot stop this background agent separately')
      await Promise.all(children.map(([taskId]) => this.stopTask(sessionId, taskId)))
      this.finishChildren(sessionId, 'stopped')
      return
    }
    this.cancelPermissions(sessionId)
    this.finishChildren(sessionId, 'stopped')
    await this.connection().agent.notify(acp.methods.agent.session.cancel, { sessionId })
  }

  canReleaseSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    const capabilities = this.initializeCapabilities()
    if (!session || this.status !== 'ready' || this.stopping || !this.opened || this.opened.connection.signal.aborted
      || !usesAntigravity(this.options) || !this.options.args?.includes('--process-per-session')
      || !capabilities?.sessionCapabilities?.close || !(capabilities.loadSession || capabilities.sessionCapabilities.resume)
      || this.activeTurns.has(sessionId) || this.agentTurns.has(sessionId) || this.replayUpdates.has(sessionId)
      || this.replaying.has(sessionId) || this.closing.has(session) || this.configuring.has(session)) return false
    for (const child of this.children.values()) if (child.root === sessionId && !child.terminal) return false
    for (const pending of this.pendingPermissions.values()) if (this.rootSession(pending.sessionId) === sessionId) return false
    for (const pending of this.pendingInputs.values()) if (this.rootSession(pending.sessionId) === sessionId) return false
    return true
  }

  // Antigravity keeps the shared ACP transport open when a single worker
  // exits. The session ID remains resumable, but is no longer attached.
  private missingWorker(error: unknown): boolean {
    return usesAntigravity(this.options) && error instanceof acp.RequestError && error.code === -32002
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.closing.add(session)
    try {
      if (this.activeTurns.has(sessionId)) await this.cancel(sessionId)
      if (this.sessions.get(sessionId) !== session) return
      this.cancelPermissions(sessionId)
      if (this.initializeCapabilities()?.sessionCapabilities?.close) {
        await this.connection().agent.request(acp.methods.agent.session.close, { sessionId })
      }
    } catch (error) {
      if (!this.missingWorker(error)) throw error
    } finally {
      this.closing.delete(session)
    }
    this.forgetSession(session)
  }

  private forgetSession(session: AcpSessionRecord): void {
    const sessionId = session.id
    if (this.sessions.get(sessionId) !== session) return
    this.cancelPermissions(sessionId)
    this.completions.delete(sessionId)
    this.activeTurns.delete(sessionId)
    this.finishAgentTurn(sessionId, 'cancelled')
    this.sessions.delete(sessionId)
    this.finishChildren(sessionId, 'stopped')
    for (const [id, child] of this.children) if (child.root === sessionId) this.children.delete(id)
    for (const key of this.toolCalls.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.toolCalls.delete(key)
    }
    for (const key of this.toolTurns.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.toolTurns.delete(key)
    }
    this.emit({
      type: 'session.closed',
      providerId: this.options.id,
      sessionId,
      cwd: session.cwd,
      occurredAt: now(),
    })
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async stop(): Promise<void> {
    this.stopping = true
    try {
      await this.disconnect('stopped', 'The agent was stopped. Send another message to resume this chat.')
    } finally {
      this.stopping = false
      this.setStatus('stopped')
    }
  }

  // Detach first so a late reply, stderr chunk, or close from this transport
  // cannot mutate a replacement connection (even for the same session ID).
  private async disconnect(reason: 'failed' | 'stopped', message: string): Promise<void> {
    const opened = this.opened
    this.lifecycle += 1
    this.opened = undefined
    this.initialized = undefined
    this.startPromise = undefined
    this.interruptStart?.(new Error(message))
    this.interruptStart = undefined
    for (const sessionId of this.sessions.keys()) { this.cancelPermissions(sessionId); this.finishChildren(sessionId, reason) }
    for (const [sessionId, turnId] of [...this.activeTurns, ...this.agentTurns]) {
      this.emit({ type: 'turn.failed', providerId: this.options.id, sessionId, turnId, message, occurredAt: now() })
    }
    this.sessions.clear()
    this.children.clear()
    this.activeTurns.clear()
    this.agentTurns.clear()
    this.completions.clear()
    this.toolCalls.clear()
    this.toolTurns.clear()
    this.replaying.clear()
    this.replayUpdates.clear()
    this.geminiConfigRequests.clear()
    if (opened) await opened.close()
  }

  private initialized: acp.InitializeResponse | undefined

  private initializeCapabilities(): acp.AgentCapabilities | undefined {
    return this.initialized?.agentCapabilities
  }

  private ensureStarted(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error(`${this.options.label} ACP provider is stopping`))
    if (this.status === 'ready' && this.opened) return Promise.resolve()
    if (this.startPromise) return this.startPromise
    this.stderrTail = ''
    const startup = this.start(++this.lifecycle)
    this.startPromise = startup
    this.setStatus('starting')
    return startup
  }

  private async start(lifecycle: number): Promise<void> {
    // Bound launch and negotiation only. Prompts and session replays can take
    // much longer, and share this transport with unrelated conversations.
    const interrupted = new Promise<never>((_, reject) => { this.interruptStart = reject })
    const timeout = setTimeout(() => {
      if (lifecycle === this.lifecycle) this.interruptStart?.(new Error(`${this.options.label} ACP connection timed out after 30 seconds. Try again.`))
    }, 30_000)
    timeout.unref()
    try {
      // Publish startPromise before the factory or a status listener can reenter.
      const initialized = await Promise.race([interrupted, Promise.resolve().then(() => this.initialize(lifecycle))])
      if (lifecycle !== this.lifecycle || !this.opened) throw new Error(`${this.options.label} ACP provider stopped while initializing`)
      this.opened.connection.signal.throwIfAborted()
      this.interruptStart = undefined
      this.ready(initialized)
    } catch (error) {
      if (lifecycle !== this.lifecycle) throw error
      const detail = this.stderrTail.trim()
      const message = detail ? `${errorMessage(error)}: ${detail}` : errorMessage(error)
      const failure = new Error([message, this.options.setupHint].filter(Boolean).join('\n\n'), { cause: error })
      void this.disconnect('failed', failure.message).catch(() => {})
      this.setStatus('failed', failure.message)
      throw failure
    } finally {
      clearTimeout(timeout)
    }
  }

  private async initialize(lifecycle: number): Promise<acp.InitializeResponse> {
    if (lifecycle !== this.lifecycle || this.stopping) throw new Error(`${this.options.label} ACP provider stopped while starting`)
    if (usesLegacyGeminiCli(this.options) && this.options.prepareGeminiReasoning) {
      try {
        await this.options.prepareGeminiReasoning()
        this.geminiReasoningProblem = undefined
      } catch (error) {
        this.geminiReasoningProblem = 'Gemini reasoning controls are unavailable: ' + errorMessage(error)
      }
      if (lifecycle !== this.lifecycle || this.stopping) throw new Error('Gemini stopped during configuration')
    }
    const current = () => lifecycle === this.lifecycle && !this.stopping
    const app = acp.client({ name: 'Alto' })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => (
        current() ? this.requestPermission(ctx.params) : { outcome: { outcome: 'cancelled' } }
      ))
      .onRequest(acp.methods.client.elicitation.create, (ctx) => current() ? this.requestInput(ctx.params) : { action: 'cancel' })
      .onNotification(CHILD_UPDATE, childNotification, (ctx) => { if (current()) this.acceptChild(ctx.params) })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        if (current()) this.acceptUpdate(ctx.params)
      })
    const opened = this.options.openConnection
      ? await this.options.openConnection(app)
      : await spawnConnection(this.options, app, (text) => { if (current()) this.recordStderr(text) })
    if (lifecycle !== this.lifecycle || this.stopping) {
      await opened.close()
      throw new Error(`${this.options.label} ACP provider stopped while starting`)
    }
    this.opened = opened
    void opened.connection.closed.then(() => {
      if (this.opened !== opened || !current()) return
      if (this.interruptStart) {
        this.interruptStart(new Error('ACP agent connection closed during initialization'))
        return
      }
      const message = this.stderrTail.trim() || 'ACP agent connection closed'
      void this.disconnect('failed', message).catch(() => {})
      this.setStatus('failed', message)
    })

    try {
      const initialized = await opened.connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { elicitation: { form: {} }, session: { compaction: {} }, _meta: childCapabilities },
        clientInfo: {
          name: 'Alto',
          version: this.options.clientVersion ?? '0.1.0',
        },
      })
      if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
        throw new Error(`ACP protocol mismatch: Alto supports ${acp.PROTOCOL_VERSION}, agent selected ${initialized.protocolVersion}`)
      }
      if (usesAntigravity(this.options) && this.options.id === 'gemini-vertex') {
        if (!supportsAgentAuth(initialized, 'agent-platform')) throw new Error('Antigravity did not advertise Vertex AI authentication (agent-platform).')
        // Select the Cloud project identity before the worker can open or list a session.
        await opened.connection.agent.request(acp.methods.agent.authenticate, { methodId: 'agent-platform' })
      }
      return initialized
    } catch (error) {
      throw this.options.id === 'gemini-vertex' ? this.sessionError(error) : error
    }
  }

  private ready(initialized: acp.InitializeResponse): void {
    this.initialized = initialized
    const advertised = initialized.agentCapabilities
    this.capabilities = {
      images: advertised?.promptCapabilities?.image === true,
      resources: true,
      mcpServers: advertised?.mcpCapabilities != null,
      sessionHistory: advertised?.loadSession === true
        || advertised?.sessionCapabilities?.list != null
        || advertised?.sessionCapabilities?.resume != null,
      sessionList: advertised?.sessionCapabilities?.list != null,
      sessionModes: false,
      steering: isRecord(initialized._meta?.steering) && initialized._meta.steering.supported === true,
      interruptSteering: true,
      subagents: supportsChildren(initialized._meta),
    }
    this.version = initialized.agentInfo?.version ?? undefined
    this.setStatus('ready')
  }

  private connection(): acp.ClientConnection {
    if (!this.opened || this.status !== 'ready') {
      throw new Error(`${this.options.label} ACP provider is not ready`)
    }
    return this.opened.connection
  }

  private requestPermission(
    request: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const session = this.sessions.get(this.rootSession(request.sessionId))
    if (!session || this.stopping || this.children.get(request.sessionId)?.terminal) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const turnId = this.sessionTurn(request.sessionId)
    const requestId = randomUUID()
    const response = new Promise<acp.RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { sessionId: request.sessionId, toolCallId: request.toolCall.toolCallId, options: request.options, resolve })
    })
    this.emit({
      type: 'permission.requested',
      requestId,
      providerId: this.options.id,
      sessionId: request.sessionId,
      ...(turnId ? { turnId } : {}),
      toolCallId: request.toolCall.toolCallId,
      title: request.toolCall.title
        ?? this.toolCalls.get(toolKey(request.sessionId, request.toolCall.toolCallId))?.title
        ?? 'Tool call',
      options: request.options.map((option) => ({
        id: option.optionId,
        label: option.name,
        kind: option.kind,
      })),
      occurredAt: now(),
    })

    if ((this.children.get(request.sessionId)?.permissionMode ?? session.options.permissionMode) === 'full') {
      const selected = request.options.find((option) => option.kind === 'allow_once')
        ?? request.options.find((option) => option.kind === 'allow_always')
      if (selected) void this.resolvePermission(requestId, selected.optionId)
      else this.finishPermission(requestId)
    }
    return response
  }

  async resolvePermission(requestId: string, optionId: string): Promise<void> {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) throw new Error('This permission request is no longer pending')
    if (!pending.options.some((option) => option.optionId === optionId)) throw new Error('Invalid permission option')
    this.finishPermission(requestId, optionId)
  }

  private finishPermission(requestId: string, optionId?: string): void {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return
    this.pendingPermissions.delete(requestId)
    const turnId = this.sessionTurn(pending.sessionId)
    this.emit({
      type: 'permission.resolved',
      requestId,
      providerId: this.options.id,
      sessionId: pending.sessionId,
      ...(turnId ? { turnId } : {}),
      toolCallId: pending.toolCallId,
      ...(optionId ? { optionId } : {}),
      occurredAt: now(),
    })
    pending.resolve(optionId
      ? { outcome: { outcome: 'selected', optionId } }
      : { outcome: { outcome: 'cancelled' } })
  }

  private requestInput(request: acp.CreateElicitationRequest): Promise<acp.CreateElicitationResponse> {
    if (request.mode !== 'form' || !('sessionId' in request) || typeof request.sessionId !== 'string' || !this.sessions.has(this.rootSession(request.sessionId))
      || this.children.get(request.sessionId)?.terminal || !isRecord(request.requestedSchema)) return Promise.resolve({ action: 'cancel' })
    const requestId = randomUUID()
    const sessionId = request.sessionId
    const schema = request.requestedSchema
    const response = new Promise<acp.CreateElicitationResponse>((resolve) => {
      this.pendingInputs.set(requestId, { sessionId, schema, resolve })
    })
    this.emit({ type: 'input.requested', providerId: this.options.id, sessionId, requestId,
      message: request.message, schema, occurredAt: now() })
    return response
  }

  async resolveInput(requestId: string, response: unknown): Promise<void> {
    const pending = this.pendingInputs.get(requestId)
    if (!pending) throw new Error('This question is no longer pending')
    if (!isRecord(response) || !['accept', 'decline', 'cancel'].includes(String(response.action))) throw new Error('Invalid answer')
    if (response.action === 'accept') {
      if (!isRecord(response.content)) throw new Error('Answers are required')
      const properties = isRecord(pending.schema.properties) ? pending.schema.properties : {}
      const required = Array.isArray(pending.schema.required) ? pending.schema.required : []
      for (const [key, field] of Object.entries(properties)) {
        if (!isRecord(field)) continue
        const value = response.content[key]
        if (value === undefined) { if (required.includes(key)) throw new Error(`${key} is required`); continue }
        const validType = field.type === 'array' ? Array.isArray(value) && value.every((item) => typeof item === 'string')
          : field.type === 'integer' ? typeof value === 'number' && Number.isInteger(value)
          : typeof value === field.type
        if (!validType) throw new Error(`Invalid value for ${key}`)
        const choices = Array.isArray(field.enum) ? field.enum : Array.isArray(field.oneOf)
          ? field.oneOf.filter(isRecord).map((option) => option.const) : undefined
        if (choices && !choices.includes(value)) throw new Error(`Choose an offered value for ${key}`)
      }
    }
    this.pendingInputs.delete(requestId)
    this.emit({ type: 'input.resolved', providerId: this.options.id, sessionId: pending.sessionId, requestId, occurredAt: now() })
    pending.resolve(response as acp.CreateElicitationResponse)
  }

  async configure(sessionId: string, configId: string, value: string): Promise<AgentConfigOption[]> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('Invalid agent configuration option')
    if (!usesLegacyGeminiCli(this.options) || !session.legacyConfig || (configId !== '__model' && configId !== GEMINI_REASONING_ID)) {
      this.configuring.set(session, (this.configuring.get(session) ?? 0) + 1)
      try { return await this.configureOption(session, configId, value) }
      finally {
        const count = this.configuring.get(session)! - 1
        if (count) this.configuring.set(session, count)
        else this.configuring.delete(session)
      }
    }
    // Both controls use the same native model setter. Read the active model
    // only after the previous selection for this session has taken effect.
    const previous = this.geminiConfigRequests.get(sessionId)
    const next = (previous ?? Promise.resolve()).catch(() => {}).then(() => {
      if (this.sessions.get(sessionId) !== session) throw new Error('ACP session closed while changing configuration')
      return this.configureOption(session, configId, value)
    })
    this.geminiConfigRequests.set(sessionId, next)
    try { return await next } finally {
      if (this.geminiConfigRequests.get(sessionId) === next) this.geminiConfigRequests.delete(sessionId)
    }
  }

  private async configureOption(session: AcpSessionRecord, configId: string, value: string): Promise<AgentConfigOption[]> {
    const sessionId = session.id
    const legacyGemini = usesLegacyGeminiCli(this.options) && session.legacyConfig
    const thinking = legacyGemini && configId === GEMINI_REASONING_ID
    const nativeId = thinking ? '__model' : configId
    const option = session.configOptions?.find((option) => option.id === nativeId)
    if (this.options.id === 'pi' && option) assertNonGeminiSelection([{ ...option, currentValue: value }])
    const choices = this.offeredConfig(session).find((candidate) => candidate.id === configId)
    const resolved = choices && resolveDraftConfigValue(this.options.id, choices, value)
    if (!option || resolved === undefined) throw new Error('Invalid agent configuration option')
    value = resolved
    const lifecycle = this.lifecycle
    let updated: AgentConfigOption[] | undefined
    let nativeValue = value
    try {
      if (session.legacyConfig && nativeId === '__model') {
        const previous = legacyGemini ? parseGeminiReasoningAlias(option.currentValue) : undefined
        if (thinking) nativeValue = geminiReasoningAlias(previous?.model ?? option.currentValue, value)
        else if (previous?.model === value) nativeValue = option.currentValue
        await this.connection().agent.request('session/set_model', { sessionId, modelId: nativeValue })
      } else if (session.legacyConfig && configId === '__mode') {
        await this.connection().agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: value })
      } else {
        const response = await this.connection().agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value })
        updated = configOptions(response)
      }
    } catch (error) {
      if (this.missingWorker(error)) this.forgetSession(session)
      // The SDK wraps an agent's ordinary Error message in data.details.
      // Preserve the useful refusal instead of displaying only "Internal error".
      if (error instanceof acp.RequestError && error.code === -32603 && error.message === 'Internal error'
        && isRecord(error.data) && typeof error.data.details === 'string' && error.data.details.trim()) {
        throw new acp.RequestError(error.code, error.data.details.trim().slice(0, 2_000), error.data)
      }
      throw error
    }
    if (lifecycle !== this.lifecycle || this.sessions.get(sessionId) !== session || this.stopping) {
      throw new Error('ACP session closed while changing configuration')
    }
    if (updated) session.configOptions = updated
    else option.currentValue = nativeValue
    this.rememberConfig(session)
    const options = this.offeredConfig(session)
    this.emit({ type: 'config.updated', providerId: this.options.id, sessionId, configOptions: options, occurredAt: now() })
    return structuredClone(options)
  }

  // Keep the CLI's choices separately so a refresh can remove a retired API model
  // without removing a native alias or changing a session's selected model.
  private offeredConfig(session?: Pick<AcpSessionRecord, 'configOptions' | 'legacyConfig'>): AgentConfigOption[] {
    // Antigravity reports its account's native ACP choices upon opening a session.
    if (usesAntigravity(this.options)) return structuredClone(session?.configOptions ?? [])
    const known = session ? session.configOptions ?? [] : this.options.initialConfig
    const config = known === undefined && usesLegacyGeminiCli(this.options)
      ? legacyGeminiCliConfig() : initialAgentConfig(this.options.id, known)
    if (this.options.id === 'pi') return withoutGeminiModels(config)
    if (session && !session.legacyConfig) return config
    if (!usesLegacyGeminiCli(this.options)) return config
    const model = config.find(option => option.id === '__model')
    if (!model) return config
    model.allowCustom ??= true

    if (this.geminiModels.length) {
      // Draft defaults come from Alto. Session aliases and labels come from the CLI.
      if (!session && !this.options.initialConfig) {
        model.options = model.options.filter(({ value }) => value === 'default' || value === 'auto')
      }
      const nativeIds = new Set(model.options.map(option => option.value))
      model.options.push(...structuredClone(this.geminiModels.filter(({ value }) => !nativeIds.has(value))))
    } else if (session) {
      legacyAgentConfig(this.options.id, config)
    }
    if (this.options.prepareGeminiReasoning && !this.geminiReasoningProblem) {
      Object.assign(model, { geminiThinking: true })
      const alias = parseGeminiReasoningAlias(model.currentValue)
      if (alias) model.currentValue = alias.model
      model.options = model.options.filter(({ value }) => !parseGeminiReasoningAlias(value))
      // Drafts read their saved preference. A different chat's last effort is session-local.
      const effort = geminiReasoningOption(model.currentValue, session === this.knownConfig ? undefined : alias?.level)
      if (effort) config.push(effort)
    }
    if (model.currentValue && !model.options.some(({ value }) => value === model.currentValue)) {
      model.options.push({ value: model.currentValue, name: model.currentValue })
    }
    return config
  }

  private rememberConfig(session: AcpSessionRecord): void {
    this.knownConfig = { configOptions: structuredClone(session.configOptions ?? []), legacyConfig: session.legacyConfig }
  }

  setGeminiModels(models: AgentConfigOption['options']): void {
    if (!usesLegacyGeminiCli(this.options) || JSON.stringify(this.geminiModels) === JSON.stringify(models)) return
    this.geminiModels = structuredClone(models)
    for (const session of this.sessions.values()) {
      if (!session.legacyConfig) continue
      this.emit({ type: 'config.updated', providerId: this.options.id, sessionId: session.id,
        configOptions: this.offeredConfig(session), occurredAt: now() })
    }
    // The registry publishes a fresh provider snapshot to draft pickers on this event.
    this.setStatus(this.status, this.error)
  }

  refreshGeminiModels(): Promise<void> {
    const load = this.options.loadGeminiModels
    if (!load) return Promise.resolve()
    this.catalogRequest ??= load().then(models => this.setGeminiModels(models))
      .catch(() => { /* Discovery is optional. Keep the last complete catalog on failure. */ })
      .finally(() => { this.catalogRequest = undefined })
    return this.catalogRequest
  }

  private cancelPermissions(sessionId: string): void {
    for (const [requestId, pending] of this.pendingInputs) {
      if (pending.sessionId === sessionId) void this.resolveInput(requestId, { action: 'cancel' })
    }
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.sessionId === sessionId) this.finishPermission(requestId)
    }
  }

  setPermissionMode(sessionId: string, mode: PermissionMode): void {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('Unknown ACP session')
    session.options.permissionMode = mode
  }

  private sessionError(error: unknown): unknown {
    if (this.options.id === 'gemini-vertex' && (errorMessage(error).includes('invalid_rapt')
      || (error instanceof acp.RequestError && JSON.stringify(error.data)?.includes('invalid_rapt')))) {
      return new Error('Google Cloud rejected the Vertex AI credentials (invalid_rapt). Run `gcloud auth application-default login` and retry.', { cause: error })
    }
    if (error instanceof acp.RequestError && error.code === -32000 && this.options.setupHint) {
      return new Error(`${error.message}\n\n${this.options.setupHint}`, { cause: error })
    }
    return error
  }

  private async withSessionAuth<T>(connection: acp.ClientConnection, request: () => Promise<T>): Promise<T> {
    try {
      return await request()
    } catch (error) {
      const opened = this.opened
      if (this.options.id !== 'gemini' || !(error instanceof acp.RequestError) || error.code !== -32000 || opened?.connection !== connection
        || !opened.authenticateWithGeminiKey || !supportsAgentAuth(this.initialized, 'gemini-api-key')) throw this.sessionError(error)
      // Try the agent's cached account first. Only the auth-required response enables this fallback.
      let authenticating = this.authenticating.get(connection)
      if (!authenticating) {
        authenticating = connection.agent.request(acp.methods.agent.authenticate, { methodId: 'gemini-api-key' })
          .finally(() => this.authenticating.delete(connection))
        this.authenticating.set(connection, authenticating)
      }
      try {
        await authenticating
        return await request()
      } catch (retryError) {
        throw this.sessionError(retryError)
      }
    }
  }

  async listSessions(options: { cwd?: string; cursor?: string } = {}): Promise<AgentSessionPage> {
    if (options.cwd && !path.isAbsolute(options.cwd)) throw new Error('ACP history cwd must be absolute')
    await this.ensureStarted()
    if (!this.initializeCapabilities()?.sessionCapabilities?.list) {
      throw new Error(`${this.options.label} does not support listing saved sessions`)
    }
    const lifecycle = this.lifecycle
    const connection = this.connection()
    const response = await this.withSessionAuth(connection, () => connection.agent.request<acp.ListSessionsResponse>(acp.methods.agent.session.list, options))
    if (lifecycle !== this.lifecycle || this.stopping || connection.signal.aborted) throw new Error('ACP provider stopped while listing sessions')
    return {
      sessions: response.sessions.map((session) => ({ id: session.sessionId, cwd: session.cwd,
        ...(session.title ? { title: session.title } : {}), ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}) })),
      ...(response.nextCursor ? { nextCursor: response.nextCursor } : {}),
    }
  }

  async loadSession(sessionId: string, options: AgentSessionOptions): Promise<AgentSession> {
    if (!path.isAbsolute(options.cwd)) throw new Error('ACP session cwd must be absolute')
    await Promise.all([this.ensureStarted(), this.refreshGeminiModels()])
    const lifecycle = this.lifecycle
    const capabilities = this.initializeCapabilities()
    let resume = options.hasTranscript === true && !!capabilities?.sessionCapabilities?.resume
    if (!resume && !capabilities?.loadSession) {
      throw new Error(`${this.options.label} cannot resume saved sessions. Start a new chat to continue.`)
    }
    if (this.activeTurns.has(sessionId) || this.replayUpdates.has(sessionId)) throw new Error('ACP session is busy')
    const context = this.options.id === 'claude' ? claudeSystemContext(options.additionalContext) : {}
    // session/load emits its transcript before its response. Buffer it until
    // loading succeeds so a failed load cannot erase Alto's saved transcript.
    const updates: acp.SessionNotification[] = []
    this.replayUpdates.set(sessionId, updates)
    try {
      const connection = this.connection()
      const params = {
        ...(Object.keys(context).length ? { _meta: claudeContextMeta(context) } : {}),
        sessionId, cwd: options.cwd, mcpServers: (options.mcpServers ?? []).map(mcpServer),
        ...(options.additionalDirectories?.length ? { additionalDirectories: [...options.additionalDirectories] } : {}),
      }
      // A saved transcript needs only the worker state. Retry via load only
      // when the peer explicitly denies support for its advertised method.
      const response = await this.withSessionAuth(connection, async () => {
        if (resume) {
          try { return await connection.agent.request(acp.methods.agent.session.resume, params) }
          catch (error) {
            if (!(error instanceof acp.RequestError) || error.code !== -32601 || !capabilities?.loadSession) throw error
            resume = false
            updates.length = 0
          }
        }
        return connection.agent.request(acp.methods.agent.session.load, params)
      }).catch((error: unknown) => {
        if (this.options.id === 'gemini' && usesAntigravity(this.options) && error instanceof acp.RequestError
          && (error.code === -32002 || /unknown (session|conversation)|(session|conversation)\b.{0,100}\b(not found|does not exist)/i.test(error.message))) {
          throw new Error(`${error.message}. Alto retains the saved transcript. Start a new Gemini chat to continue with Antigravity if this session came from the previous Gemini CLI.`, { cause: error })
        }
        throw error
      })
      if (lifecycle !== this.lifecycle || this.stopping || connection.signal.aborted) throw new Error('ACP provider stopped while loading the session')
      // A resumed Claude session may retain its original system prompt. Send
      // current context once with the next prompt even when append was supplied.
      const session: AcpSessionRecord = { context: {}, id: sessionId, providerId: this.options.id, cwd: options.cwd,
        createdAt: now(), options: structuredClone(options), configOptions: configOptions(response), legacyConfig: response.configOptions == null }
      this.sessions.set(sessionId, session)
      this.rememberConfig(session)
      this.replayUpdates.delete(sessionId)
      const base = { providerId: this.options.id, sessionId, occurredAt: now() }
      if (!resume) this.emit({ ...base, type: 'session.replay', phase: 'started' })
      this.replaying.add(sessionId)
      try { for (const update of updates) this.acceptUpdate(update) }
      finally {
        this.replaying.delete(sessionId)
        if (!resume) this.emit({ ...base, type: 'session.replay', phase: 'finished' })
      }
      this.emit({ ...base, type: 'session.created', cwd: options.cwd })
      return { ...structuredClone(session), configOptions: this.offeredConfig(session) }
    } finally {
      if (this.replayUpdates.get(sessionId) === updates) this.replayUpdates.delete(sessionId)
    }
  }

  private acceptUpdate(notification: acp.SessionNotification): void {
    const replay = this.replayUpdates.get(notification.sessionId)
    if (replay) { replay.push(notification); return }
    if (!this.sessions.has(this.rootSession(notification.sessionId)) || this.children.get(notification.sessionId)?.terminal) return
    const update = notification.update
    const occurredAt = now()
    const session = this.sessions.get(this.rootSession(notification.sessionId))!
    const root = notification.sessionId === session.id
    const replaying = this.replaying.has(session.id)
    // A late update for an earlier tool call stays with the turn that started it.
    const toolTurn = update.sessionUpdate === 'tool_call_update' ? this.toolTurns.get(toolKey(notification.sessionId, update.toolCallId)) : undefined
    let turnId = toolTurn ?? this.sessionTurn(notification.sessionId)
    if (!turnId && root && !replaying && ['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(update.sessionUpdate)) {
      turnId = this.startAgentTurn(session.id)
    }
    if (update.sessionUpdate === 'tool_call' && turnId) this.toolTurns.set(toolKey(notification.sessionId, update.toolCallId), turnId)
    const base = { providerId: this.options.id, sessionId: notification.sessionId, occurredAt }
    if (update.sessionUpdate === 'compaction_update') {
      if (notification.sessionId === session.id && update.status === 'completed') session.context = {}
      this.emit({ ...base, ...(turnId ? { turnId } : {}),
        type: update.status === 'in_progress' ? 'tool.started' : 'tool.updated',
        toolCallId: `compaction:${update.compactionId}`, title: 'Compact context',
        status: update.status === 'cancelled' ? 'failed' : update.status,
      })
      return
    }
    if (update.sessionUpdate === 'config_option_update') {
      session.configOptions = configOptions(update)
      session.legacyConfig = false
      this.rememberConfig(session)
      this.emit({ ...base, type: 'config.updated', configOptions: this.offeredConfig(session) }); return
    }
    if (update.sessionUpdate === 'current_mode_update') {
      const mode = session.configOptions?.find((option) => option.category === 'mode')
      if (mode) { mode.currentValue = update.currentModeId; this.rememberConfig(session); this.emit({ ...base, type: 'config.updated', configOptions: this.offeredConfig(session) }) }
      return
    }
    if (update.sessionUpdate === 'usage_update') {
      this.emit({ ...base, type: 'usage.updated', used: update.used, size: update.size, ...(update.cost ? { cost: update.cost } : {}) })
      // Claude reports cost only with a cycle's result, which ends the work
      // the agent started on its own.
      if (root && (update.cost || isRecord(update._meta?.['_claude/origin']))) this.finishAgentTurn(session.id, 'end_turn')
      return
    }
    if (update.sessionUpdate === 'available_commands_update') {
      this.emit({ ...base, type: 'commands.updated', commands: update.availableCommands.map(({ name, description }) => ({ name, description })) }); return
    }
    const content = updateContent(update)
    if (content) {
      const role = update.sessionUpdate === 'agent_message_chunk'
        ? 'agent'
        : update.sessionUpdate === 'agent_thought_chunk'
          ? 'thought'
          : 'user'
      this.emit({
        type: 'message.delta',
        providerId: this.options.id,
        sessionId: notification.sessionId,
        ...(turnId ? { turnId } : {}),
        ...('messageId' in update && update.messageId ? { messageId: update.messageId } : {}),
        role,
        content,
        occurredAt,
      })
      return
    }

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const key = toolKey(notification.sessionId, update.toolCallId)
      const call = mergeToolCall(update.sessionUpdate === 'tool_call' ? undefined : this.toolCalls.get(key), update)
      this.toolCalls.set(key, call)
      this.emit({
        type: update.sessionUpdate === 'tool_call' ? 'tool.started' : 'tool.updated',
        providerId: this.options.id,
        sessionId: notification.sessionId,
        ...(turnId ? { turnId } : {}),
        ...toolCallFields(call, update),
        occurredAt,
      })
      return
    }

    if (update.sessionUpdate !== 'plan') return
    this.emit({
      type: 'plan.updated',
      providerId: this.options.id,
      sessionId: notification.sessionId,
      ...(turnId ? { turnId } : {}),
      entries: update.entries.map((entry) => ({
        content: entry.content,
        status: entry.status,
        priority: entry.priority,
      })),
      occurredAt,
    })
  }

  private recordStderr(text: string): void {
    this.stderrTail = `${this.stderrTail}${text}`.slice(-4000)
  }

  private setStatus(status: AgentProviderSnapshot['status'], error?: string): void {
    this.status = status
    this.error = error
    this.emit({
      type: 'provider.status',
      providerId: this.options.id,
      status,
      ...(error ? { error } : {}),
      occurredAt: now(),
    })
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(structuredClone(event))
  }
}

const plugin: HarnessPlugin<AcpProviderConfig> = (ctx: Context, config) => {
  const id = config.id?.trim() || 'claude'
  const label = config.label?.trim() || 'Claude'
  const module = config.module?.trim()
  const catalog = usesLegacyGeminiCli(config) ? new AbortController() : undefined
  const provider = new AcpProcessProvider({
    id,
    ...(catalog ? {
      prepareGeminiReasoning: () => ensureGeminiReasoningAliases({ ...process.env, ...config.env }),
      loadGeminiModels: async () => {
        const models = await fetchGeminiChatModels({ ...process.env, ...config.env }, catalog.signal)
        catalog.signal.throwIfAborted()
        return models
      },
    } : {}),
    label,
    ...(module ? { module } : { command: config.command?.trim() || 'claude-agent-acp' }),
    ...(config.args ? { args: [...config.args] } : {}),
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...(config.env ? { env: { ...config.env } } : {}),
    ...(config.setupHint ? { setupHint: config.setupHint } : {}),
    ...(config.initialConfig ? { initialConfig: structuredClone(config.initialConfig) } : {}),
  })
  ctx.agents.register(ctx, provider)
  if (catalog) ctx.effect(() => {
    void provider.refreshGeminiModels()
    const timer = setInterval(() => void provider.refreshGeminiModels(), 60 * 60 * 1000)
    timer.unref()
    return () => { clearInterval(timer); catalog.abort() }
  }, 'gemini.modelCatalog')
}

plugin.inject = ['agents']

export default plugin
