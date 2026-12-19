import type { AgentConfigOption, AgentProviderSnapshot } from '../../src/server/services/agent-registry.js'
import type { ClientDraft, ClientHostService, ClientHostSnapshot } from '../../src/client/plugin-api.js'
import { isRecord, type LocalProject, type LocalProjectInput, type PermissionMode, type ThreadSummary } from '../../src/shared/protocol.js'
import type { AgentConfigSelection, ClientSessionService, ClientSessionSnapshot } from './session-api.js'
import { AGENT_CHATS_STATE, agentChatStateKey, isAgentChatId, type AgentChat, type AgentChatCatalog, agentPromptInput } from './agent-chats-api.js'
import { configuredDefaults } from './session-defaults.js'
import { MODEL_DEFAULTS_DISCOVER, type ModelDefaultsUpdate } from './model-defaults-api.js'
import { beginModelChoice, failModelChoice, rememberedModelDefaults, rememberModelChoice, saveModelDefaults, type ModelChoiceIntent } from './model-defaults-memory.client.js'
import { draftAgentConfig, resolveDraftConfigValue } from './agent-model-options.js'
import { projectForWorkspace } from './ui/history-model.js'
import type { ActivityItem } from './ui/transcript.js'

/** Accepts a full chat from an older server; current servers publish it as state. */
function openedChat(value: unknown): AgentChat | undefined {
  return isRecord(value) && Array.isArray(value.activities) ? value as unknown as AgentChat : undefined
}

const emptyCatalog: AgentChatCatalog = { providers: [], threads: [] }
const EMPTY_SKILLS: ClientSessionSnapshot['skills'] = []
const EMPTY_ACTIVITIES: ActivityItem[] = []
const chatOpenRetryDelays = [100, 200, 400, 800, 1_600, 3_200, 3_200]

interface ChatOpenOperation {
  cancelWait?: () => void
}

// A reconnect can restore dozens of panes at once. Leave space in the
// socket's 32-command limit for foreground controls and other plugins.
const chatOpenQueues = new WeakMap<ClientHostService, { active: number; waiting: Set<() => void> }>()

async function requestChatOpen(host: ClientHostService, id: string, operation: ChatOpenOperation, current: () => boolean) {
  let queue = chatOpenQueues.get(host)
  if (!queue) chatOpenQueues.set(host, queue = { active: 0, waiting: new Set() })
  const { waiting } = queue
  if (queue.active < 8) queue.active++
  else {
    const admitted = await new Promise<boolean>(resolve => {
      const enter = () => resolve(true)
      waiting.add(enter)
      operation.cancelWait = () => { if (waiting.delete(enter)) resolve(false) }
    })
    delete operation.cancelWait
    if (!admitted) return
  }
  try {
    if (current()) return await host.call('agent-chats.open', { id })
  } finally {
    const next = waiting.values().next().value
    if (next) { waiting.delete(next); next() }
    else queue.active--
  }
}

const projectedSummaries = new WeakMap<LocalProject[], {
  lists: WeakMap<ThreadSummary[], ThreadSummary[]>
  entries: WeakMap<ThreadSummary, ThreadSummary>
}>()
const mergedThreadLists = new WeakMap<ThreadSummary[], WeakMap<ThreadSummary[], ThreadSummary[]>>()

function agentSummaries(projects: LocalProject[], threads: ThreadSummary[]): ThreadSummary[] {
  let cache = projectedSummaries.get(projects)
  if (!cache) projectedSummaries.set(projects, cache = { lists: new WeakMap(), entries: new WeakMap() })
  const { lists, entries } = cache
  let summaries = lists.get(threads)
  if (!summaries) {
    // Catalog patches keep unmodified rows by reference. A timestamp change
    // in one chat should only repeat project matching for that row.
    summaries = threads.map((thread) => {
      const previous = entries.get(thread)
      if (previous) return previous
      const project = projectForWorkspace(projects, thread.cwd)
      const summary = project ? { ...thread, projectId: project.id } : thread
      entries.set(thread, summary)
      return summary
    })
    lists.set(threads, summaries)
  }
  return summaries
}

function mergedThreads(nativeThreads: ThreadSummary[], summaries: ThreadSummary[]): ThreadSummary[] {
  let bySummaries = mergedThreadLists.get(nativeThreads)
  if (!bySummaries) mergedThreadLists.set(nativeThreads, bySummaries = new WeakMap())
  let merged = bySummaries.get(summaries)
  if (!merged) {
    // Share the merged, sorted thread catalog across all mounted panes instead
    // of rebuilding and sorting it once per tab on every catalog update.
    merged = [...new Map([...nativeThreads, ...summaries].map((thread) => [thread.id, thread])).values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
    bySummaries.set(summaries, merged)
  }
  return merged
}

function isLocalDiscoverableAcpProvider(provider: AgentProviderSnapshot | undefined): boolean {
  return provider?.protocol === 'acp'
    && !provider.remoteLocation
    && (!provider.location || provider.location.id === 'local')
    && provider.capabilities.durableSession !== true
}

function chatStatus(provider: AgentProviderSnapshot | undefined, chat: AgentChat | undefined, turn: AgentChat['turn']): ClientSessionSnapshot['agentStatus'] {
  if (chat?.remote && chat.remote.state !== 'connected') {
    return { state: 'waiting', label: chat.remote.state === 'ended' ? 'Remote agent stopped' : 'Reconnecting to remote agent' }
  }
  if (chat?.requests.length) {
    const question = chat.requests.some(request => request.method === 'agent/requestUserInput')
    return { state: 'waiting', label: question ? 'Waiting for your reply' : 'Waiting for approval' }
  }
  if (turn === 'idle') return { state: 'idle', label: provider?.label ?? 'Agent' }
  if (turn === 'sending' && provider && isLocalDiscoverableAcpProvider(provider)
    && (!chat || !provider.activeSessionIds?.includes(chat.summary.providerSessionId))) {
    return { state: 'starting', label: chat ? `Resuming ${provider.label}…` : `Connecting to ${provider.label}…` }
  }
  return { state: 'running', label: 'Working' }
}

export class AgentSessionService implements ClientSessionService {
  private configurationKey = ''
  private draftConfig = new Map<string, string>()
  private discoveredConfig = new Map<string, { baseline: AgentConfigOption[] | undefined; configOptions: AgentConfigOption[] }>()
  private modelDiscovery: { providerId: string; cwd: string; pending: Promise<void> } | undefined
  private configuration: NonNullable<AgentChat['configOptions']> = []
  private models: NonNullable<ClientSessionSnapshot['models']> = []
  private workspaceNameKey = ''
  private workspaceName: string | undefined
  private providersKey = ''
  private providerSnapshots: AgentChatCatalog['providers'] | undefined
  private providers: NonNullable<ClientSessionSnapshot['providers']> = []
  private historyInputs: { projects: LocalProject[]; native: ThreadSummary[]; agents: ThreadSummary[] } | undefined
  private nativeHistory: ClientSessionSnapshot['history'] | undefined
  private history!: ClientSessionSnapshot['history']
  private summaries: ThreadSummary[] = []
  private threads: ThreadSummary[] = []
  private nativeSnapshot: ClientSessionSnapshot | undefined
  private hostSnapshot: ClientHostSnapshot | undefined
  private state!: ClientSessionSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly cleanup: Array<() => void>
  private providerId = 'codex'
  private providerSelectionChanged = false
  private permissionMode: PermissionMode | undefined
  private threadId: string | undefined
  private selectedWorkspace: string | undefined
  private disconnectedEpoch: number | undefined
  private chat: AgentChat | undefined
  private creating: Promise<string> | undefined
  private sending = false
  private startupPrompt: ActivityItem | undefined
  /** A local prompt shown until the server records it under the same id. */
  private pendingPrompt: ActivityItem | undefined
  private promptTimer: ReturnType<typeof setTimeout> | undefined
  private checkDelivery: (() => void) | undefined
  private generation = 0
  private disposed = false
  private pendingRestore: string | undefined
  private problem: string | undefined
  private revision = 0
  private configuring: Promise<void> = Promise.resolve()
  private requestedState: string | undefined
  private openingChat: ChatOpenOperation | undefined
  private openProblem: string | undefined

  constructor(
    private readonly native: ClientSessionService,
    private readonly host: ClientHostService,
    private readonly options: { restoreThreadId?: string; persist?: (id?: string) => void; useDefaults?: boolean } = {},
  ) {
    this.providerSelectionChanged = options.useDefaults === false
    this.pendingRestore = options.restoreThreadId
    this.cleanup = [native.subscribe(() => this.syncExternal()), host.subscribe(() => this.syncExternal())]
    this.sync()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  snapshot = (): ClientSessionSnapshot => this.state

  private catalog(): AgentChatCatalog {
    const value = this.host.snapshot().snapshot?.extensions[AGENT_CHATS_STATE]
    return isRecord(value) && Array.isArray(value.providers) && Array.isArray(value.threads)
      ? value as unknown as AgentChatCatalog : emptyCatalog
  }

  private syncExternal(): void {
    // A host update first reaches the native session, then this wrapper. Both
    // subscriptions see the same immutable inputs; publish that state once.
    if (this.native.snapshot() === this.nativeSnapshot && this.host.snapshot() === this.hostSnapshot) return
    this.sync()
  }

  private syncHistory(native: ClientSessionSnapshot, catalog: AgentChatCatalog): void {
    // Structural extension patches preserve untouched arrays. Transcript,
    // status, and unrelated extension updates do not change these inputs.
    const previous = this.historyInputs
    if (previous?.projects !== native.projects || previous.native !== native.threads || previous.agents !== catalog.threads) {
      this.historyInputs = { projects: native.projects, native: native.threads, agents: catalog.threads }
      this.summaries = agentSummaries(native.projects, catalog.threads)
      this.threads = mergedThreads(native.threads, this.summaries)
    }
    if (this.nativeHistory !== native.history || this.history?.entries !== this.threads) {
      this.nativeHistory = native.history
      this.history = { ...native.history, entries: this.threads }
    }
  }

  private sync(): void {
    if (this.disposed) return
    const native = this.native.snapshot()
    this.nativeSnapshot = native
    this.hostSnapshot = this.host.snapshot()
    const catalog = this.catalog()
    if (!this.providerSelectionChanged && !this.pendingRestore && !this.threadId && !native.threadId
      && !this.creating && !this.sending && native.turn.tag === 'idle' && !native.activities.length) {
      const defaults = rememberedModelDefaults(this.host)
      const preferred = defaults?.providerId ?? 'codex'
      const available = preferred === 'codex' || catalog.providers.some((provider) => provider.id === preferred)
      if (defaults && available && this.providerId !== preferred) {
        this.providerId = preferred
        this.draftConfig.clear()
        this.problem = undefined
      }
    }
    // A socket can reopen before its first snapshot. Avoid requesting a chat
    // from the old catalog or displaying a stale open failure on the new link.
    if (!this.hostSnapshot.connected) {
      this.disconnectedEpoch = this.hostSnapshot.connectionEpoch
      this.requestedState = undefined
      this.modelDiscovery = undefined
      this.cancelChatOpen()
    } else if (this.disconnectedEpoch !== this.hostSnapshot.connectionEpoch) {
      this.disconnectedEpoch = undefined
    }
    const provider = catalog.providers.find((candidate) => candidate.id === this.providerId)
    if (catalog.providers !== this.providerSnapshots) {
      this.providerSnapshots = catalog.providers
      const choices = catalog.providers.map(({ id, label, agentId, location, status, error, capabilities, configOptions }) => {
        const agentChoices = configOptions?.filter((option) => option.category === 'agent') ?? []
        return { id, label, ...(agentId ? { agentId } : {}), ...(location ? { location } : {}),
          ...(status === undefined ? {} : { status }), ...(error === undefined ? {} : { error }),
          ...(capabilities.permissionModes === undefined ? {} : { capabilities: { permissionModes: capabilities.permissionModes } }),
          ...(agentChoices.length ? { configOptions: agentChoices } : {}),
        }
      })
      const providersKey = JSON.stringify(choices)
      if (!this.providers.length || providersKey !== this.providersKey) {
        this.providersKey = providersKey
        this.providers = [{ id: 'codex', label: 'Codex' }, ...choices]
      }
    }
    const providers = this.providers
    this.syncHistory(native, catalog)
    const { summaries, threads } = this
    // Only connection, projects, and history are shared. Codex's active turn,
    // model, and project selection must not leak into an ACP conversation.
    const common = { revision: ++this.revision, providers, providerId: this.providerId,
      connected: native.connected, connectionError: native.connectionError, projects: native.projects,
      threads, history: this.history }
    if (this.providerId === 'codex') this.state = { ...native, ...common }
    else {
      const online = native.connected && this.hostSnapshot.connected && this.disconnectedEpoch === undefined
      this.syncChat(catalog, online)
      const chat = this.chat
      const requests = chat?.requests ?? []
      const workspace = chat?.summary.cwd ?? (this.threadId ? this.selectedWorkspace : undefined) ?? native.session.workspace
      this.syncWorkspaceName(provider?.remoteLocation && !this.threadId && !chat ? workspace : undefined)
      const remoteWorkspaceName = chat?.remote?.workspaceName ?? this.workspaceName
      const project = projectForWorkspace(native.projects, workspace)
      let activities = chat?.activities ?? EMPTY_ACTIVITIES
      const pending = this.pendingPrompt
      if (pending && activities.some((item) => item.id === pending.id)) this.clearPendingPrompt()
      else if (pending) activities = [...activities, pending]
      const retrying = this.pendingPrompt && (this.sending || this.promptTimer !== undefined)
      const problem = this.problem ?? this.openProblem ?? (retrying ? undefined : chat?.problem)
      const turn = chat?.turn === 'running' ? 'running'
        : this.sending || this.creating || this.promptTimer !== undefined ? 'sending' : chat?.turn ?? 'idle'
      const acceptedPrompt = this.startupPrompt && activities.find((item) => item.kind === 'user')
      const remoteStarting = Boolean(this.startupPrompt && !acceptedPrompt && !problem && turn !== 'idle')
      if (this.startupPrompt) {
        // Provisioning and journal acknowledgement arrive separately. Keep the
        // submitted bubble (and its React key) in place throughout the handoff.
        const prompt = this.startupPrompt
        activities = acceptedPrompt
          ? activities.map((item) => item === acceptedPrompt ? { ...item, ...prompt } : item)
          : [prompt, ...activities]
      }
      this.syncConfiguration(chat, provider, native)
      const config = this.configuration
      const model = config.find((option) => option.category === 'model')
      const effort = config.find((option) => option.category === 'thought_level')
      const canLiveSteer = provider?.capabilities.steering === true
      const canInterruptSteer = !canLiveSteer && provider?.capabilities.interruptSteering === true
      this.state = {
        ...common, ...(provider?.remoteLocation ? { remoteLocation: provider.remoteLocation } : {}), ...(remoteWorkspaceName ? { remoteWorkspaceName } : {}), ...(chat?.remote?.workspace ? { remoteWorkspace: chat.remote.workspace } : {}), threadId: this.threadId, canAcceptDirectInput: true, models: this.models,
        connected: online && !(this.openingChat && this.requestedState) && (!chat?.remote || chat.remote.state === 'connected'),
        agentConfig: config, ...(chat?.plan ? { agentPlan: chat.plan } : {}), ...(chat?.usage ? { agentUsage: chat.usage } : {}), ...(chat?.commands ? { agentCommands: chat.commands } : {}),
        canSteer: canLiveSteer || canInterruptSteer,
        ...(canInterruptSteer ? { steerMode: 'interrupt' as const } : canLiveSteer ? { steerMode: 'live' as const } : {}),
        acceptsImages: provider?.capabilities.images === true,
        canLoadModels: !chat && !this.threadId && isLocalDiscoverableAcpProvider(provider),
        session: { workspace, permissionMode: this.permissionMode ?? chat?.permissionMode ?? (this.threadId ? 'ask' : native.session.permissionMode), ...(model ? { model: model.currentValue } : {}), ...(effort ? { effort: effort.currentValue } : {}) },
        remoteStarting,
        activeProjectId: project?.id, projectScope: project ? 'workspace' : 'unscoped',
        turn: { tag: turn },
        agentStatus: chatStatus(provider, chat, turn),
        activities: problem ? [...activities, { id: `agent-error:${this.threadId ?? 'new'}:${problem}`,
          kind: 'status' as const, title: 'Agent error', content: problem, status: 'failed', timestamp: '' }] : activities,
        hasEarlierActivities: false, loadingEarlierActivities: false,
        skills: !provider?.remoteLocation && workspace === native.session.workspace ? native.skills : EMPTY_SKILLS,
        ...(native.harness ? { harness: { ...native.harness, pendingRequests: requests } } : {}),
      }
    }
    this.checkDelivery?.()
    for (const listener of this.listeners) listener()
    const restored = this.pendingRestore && summaries.find((thread) => thread.id === this.pendingRestore)
    if (restored) {
      this.pendingRestore = undefined
      void this.openThread(restored).catch((error: unknown) => { this.problem = String(error); this.sync() })
    }
  }

  private syncWorkspaceName(workspace: string | undefined): void {
    const key = workspace === undefined ? '' : `${this.providerId}:${workspace}`
    if (key === this.workspaceNameKey) return
    this.workspaceNameKey = key
    this.workspaceName = undefined
    if (workspace === undefined) return
    void this.host.call('agent-chats.workspace-name', { providerId: this.providerId, cwd: workspace }).then((value) => {
      if (this.disposed || this.workspaceNameKey !== key) return
      this.workspaceName = isRecord(value) && typeof value.name === 'string' ? value.name : undefined
      this.sync()
    }).catch(() => {
      // Workspace metadata is optional. A failed lookup must leave the draft
      // editable and must not start or reconnect an agent to obtain a name.
    })
  }

  private publishedChat(id: string): AgentChat | undefined {
    const current = this.host.snapshot().snapshot?.extensions[agentChatStateKey(id)]
    if (!isRecord(current) || !isRecord(current.summary) || current.summary.id !== id) return
    const chat = current as unknown as AgentChat
    // A remote replay rebuilds history from an empty list. Keep the last
    // complete transcript visible until the replacement is available.
    if (chat.remote?.replaying && this.chat?.summary.id === id && this.chat.activities.length) {
      return { ...chat, activities: this.chat.activities }
    }
    return chat
  }

  private syncChat(catalog: AgentChatCatalog, connected: boolean): void {
    const current = this.threadId ? this.publishedChat(this.threadId) : undefined
    if (current) {
      this.chat = current
      if (this.requestedState === this.threadId) this.openProblem = undefined
      this.requestedState = undefined
    } else if (this.threadId && connected && !this.openingChat && this.requestedState !== this.threadId
      && catalog.threads.some((thread) => thread.id === this.threadId)) {
      const id = this.threadId
      const generation = this.generation
      // A server restart removes per-chat extension state. Reopen the saved
      // transcript once; never send an ACP identifier through Codex history.
      void this.openChat(id, generation)
    }
  }

  private cancelChatOpen(): void {
    const operation = this.openingChat
    this.openingChat = undefined
    this.openProblem = undefined
    operation?.cancelWait?.()
  }

  private async openChat(id: string, generation: number): Promise<boolean> {
    if (!this.host.snapshot().connected || this.disconnectedEpoch !== undefined) return false
    this.cancelChatOpen()
    const operation: ChatOpenOperation = {}
    this.openingChat = operation
    this.requestedState = id
    const current = (): boolean => !this.disposed && generation === this.generation
      && this.threadId === id && this.openingChat === operation
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const value = await requestChatOpen(this.host, id, operation, current)
          if (!current()) return false
          if (!isRecord(value) || !isRecord(value.summary) || value.summary.id !== id
            || typeof value.summary.providerId !== 'string') throw new Error('Agent did not open this chat')
          const opened = value as unknown as Pick<AgentChat, 'summary' | 'permissionMode'>
          // Current servers acknowledge with metadata; the transcript arrives
          // separately as extension state. Keep it while reconnecting.
          this.chat = this.publishedChat(id) ?? openedChat(value) ?? this.chat
          this.providerId = opened.summary.providerId
          if (!this.chat) this.permissionMode ??= opened.permissionMode
          return true
        } catch (error) {
          if (!current()) return false
          const message = error instanceof Error ? error.message : String(error)
          const delay = chatOpenRetryDelays[attempt]
          // These gateway rejections happen before the open is dispatched.
          const retryable = message === 'too many in-flight browser commands'
            || /^browser program revision (?:unknown|\d+) is incompatible with server revision \d+$/u.test(message)
          if (delay !== undefined && retryable) {
            const retry = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => { delete operation.cancelWait; resolve(true) }, delay)
              operation.cancelWait = () => { clearTimeout(timer); resolve(false) }
            })
            if (!retry || !current()) return false
            continue
          }
          this.openProblem = message
          return false
        }
      }
    } finally {
      if (this.openingChat === operation) {
        this.openingChat = undefined
        this.sync()
      }
    }
  }

  private syncConfiguration(chat: AgentChat | undefined, provider: AgentProviderSnapshot | undefined, native: ClientSessionSnapshot): void {
    // Live chat configuration has its own revision. Check it before filtering
    // native models or cloning defaults on every streamed transcript update.
    const liveKey = chat ? `${this.hostSnapshot?.connectionEpoch}:${this.threadId}:${chat.configurationRevision ?? 0}` : undefined
    if (liveKey !== undefined && liveKey === this.configurationKey) return
    const remoteCodex = provider?.agentId === 'codex'
    // Local model routes carry local provider configuration and authentication.
    // Remote Codex must use only its own supported providers.
    const nativeModels = (!chat && remoteCodex ? native.harness?.codex.models?.length ? native.harness.codex.models : native.models ?? [] : [])
      .filter((model) => !model.modelProvider)
    const preferences = rememberedModelDefaults(this.host)
    const inherited = !chat && remoteCodex ? structuredClone(configuredDefaults(native.harness, preferences)) : undefined
    if (inherited?.model && !nativeModels.some((model) => model.id === inherited.model)) {
      delete inherited.model
      delete inherited.effort
    }
    const saved = preferences?.choices[this.providerId]
    const defaults = { ...inherited, ...saved }
    const discovered = this.discoveredConfig.get(this.providerId)
    const providerConfig = discovered && provider?.configOptions === discovered.baseline
      ? discovered.configOptions
      : provider?.configOptions
    if (discovered && provider?.configOptions !== discovered.baseline) this.discoveredConfig.delete(this.providerId)
    const configurationKey = liveKey
      ?? JSON.stringify([this.providerId, this.threadId, providerConfig, remoteCodex ? nativeModels : [], defaults, [...this.draftConfig]])
    if (configurationKey === this.configurationKey) return
    this.configurationKey = configurationKey
    let config = chat?.configOptions ?? []
    if (!chat && !this.threadId) {
      config = (providerConfig ?? []).filter((option) => option.category === 'agent' || option.category === 'model' || option.category === 'thought_level')
      const modelId = config.find((option) => option.category === 'model')?.id
      config = draftAgentConfig(provider?.agentId ?? provider?.id ?? '', config, (modelId ? this.draftConfig.get(modelId) : undefined) ?? defaults.model)
      if (remoteCodex && nativeModels.length) {
        const selected = nativeModels.find((model) => model.id === this.draftConfig.get('model'))
          ?? nativeModels.find((model) => model.id === defaults?.model)
          ?? nativeModels.find((model) => model.isDefault) ?? nativeModels[0]!
        config = [...config.filter((option) => option.category === 'agent'),
        { id: 'model', name: 'Model', category: 'model', currentValue: selected.id,
          options: nativeModels.map((model) => ({ value: model.id, name: model.displayName })) },
        { id: 'effort', name: 'Reasoning', category: 'thought_level', currentValue: selected.defaultReasoningEffort ?? '',
          options: (selected.supportedReasoningEfforts ?? []).map((effort) => ({ value: effort.reasoningEffort, name: effort.description ?? effort.reasoningEffort })) }]
      }
      config = config.map((option) => {
        const agentDefault = modelId && this.draftConfig.get(modelId) === 'default'
          && config.find((candidate) => candidate.id === modelId)?.options.some((candidate) => candidate.value === 'default' && candidate.name === 'Agent default')
        const value = this.draftConfig.get(option.id)
          ?? (option.category === 'model' ? defaults.model
            : option.category === 'thought_level' && !agentDefault ? defaults.effort : undefined)
        const selected = value && resolveDraftConfigValue(provider?.agentId ?? provider?.id ?? '', option, value)
        return selected ? { ...option, currentValue: selected } : option
      })
    }
    this.configuration = config
    const model = config.find((option) => option.category === 'model')
    const effort = config.find((option) => option.category === 'thought_level')
    this.models = model?.options.map((option) => ({ id: option.value, displayName: option.name,
      isDefault: option.value === model.currentValue, ...(effort ? { defaultReasoningEffort: effort.currentValue,
      supportedReasoningEfforts: effort.options.map((value) => ({ reasoningEffort: value.value, description: value.name })) } : {}) })) ?? []
  }

  // Provider selection only edits the draft. Creating a session can provision a
  // remote workstation, so send() starts it after the first prompt is submitted.
  setProvider(id: string, selection?: AgentConfigSelection): void | Promise<void> {
    const provider = this.catalog().providers.find((provider) => provider.id === id)
    if (selection) {
      const option = provider?.configOptions?.find((option) => option.category === 'agent' && option.id === selection.configId)
      if (!option?.options.some((option) => option.value === selection.value)) throw new Error('This agent is no longer available. Choose another agent.')
    }
    const sameProvider = id === this.providerId
    if (sameProvider && (!selection || this.configuration.some((option) => option.id === selection.configId && option.currentValue === selection.value))) {
      this.providerSelectionChanged = true
      return
    }
    if (selection && (this.creating || this.sending)) throw new Error('Wait for this chat to finish starting, then choose the agent again.')
    if ((this.state.threadId && this.state.activities.length > 0) || this.state.turn.tag !== 'idle') {
      if (selection) throw new Error('Start a new chat to change agent.')
      return
    }
    if (!this.state.providers?.some((provider) => provider.id === id)) return
    if (sameProvider && selection) return this.setAgentConfig(selection.configId, selection.value)
    this.cancelChatOpen()
    this.generation++
    this.pendingRestore = undefined
    this.providerSelectionChanged = true
    this.threadId = undefined
    this.chat = undefined
    this.startupPrompt = undefined
    this.clearPendingPrompt()
    this.providerId = id
    this.draftConfig.clear()
    if (selection) this.draftConfig.set(selection.configId, selection.value)
    this.configuring = Promise.resolve()
    this.problem = undefined
    this.sync()
  }
  hasSurface(id: string): boolean { return this.native.hasSurface(id) }
  async loadModels(): Promise<void> {
    if (this.providerId === 'codex') {
      await this.native.loadModels?.()
      return
    }
    const providerId = this.providerId
    const provider = this.catalog().providers.find((candidate) => candidate.id === providerId)
    if (this.threadId || this.chat || !isLocalDiscoverableAcpProvider(provider)) return
    const workspace = this.state.session.workspace
    const cwd = workspace || this.host.snapshot().snapshot?.server.projectRoot || ''
    if (!cwd) throw new Error('Choose a workspace before loading models')
    if (this.modelDiscovery?.providerId === providerId && this.modelDiscovery.cwd === cwd) return this.modelDiscovery.pending
    const baseline = provider?.configOptions
    const pending = this.host.call(MODEL_DEFAULTS_DISCOVER, { providerId, cwd }).then((result) => {
      if (this.disposed || this.modelDiscovery?.pending !== pending || this.state.session.workspace !== workspace
        || !isRecord(result) || !Array.isArray(result.configOptions)) return
      const currentProvider = this.catalog().providers.find((candidate) => candidate.id === providerId)
      if (currentProvider?.configOptions === baseline) {
        this.discoveredConfig.set(providerId, {
          baseline,
          configOptions: result.configOptions as unknown as AgentConfigOption[],
        })
      }
      if (this.providerId === providerId && !this.threadId && !this.chat) this.sync()
    }).finally(() => {
      if (this.modelDiscovery?.pending === pending) this.modelDiscovery = undefined
    })
    this.modelDiscovery = { providerId, cwd, pending }
    return pending
  }
  saveModelDefaults(update: ModelDefaultsUpdate): Promise<void> { return saveModelDefaults(this.host, update) }
  setModel(model: string | undefined): void | Promise<void> {
    this.providerSelectionChanged = true
    if (this.providerId === 'codex') return this.native.setModel(model)
    const option = this.configuration.find((option) => option.category === 'model')
    if (option && model) return this.setAgentConfig(option.id, model)
  }
  setEffort(effort: string | undefined): void {
    this.providerSelectionChanged = true
    if (this.providerId === 'codex') this.native.setEffort(effort)
    else { const option = this.configuration.find((option) => option.category === 'thought_level'); if (option && effort) this.setAgentConfig(option.id, effort) }
  }
  setAgentConfig(configId: string, value: string): void | Promise<void> {
    this.providerSelectionChanged = true
    const id = this.threadId
    const providerId = this.providerId
    const option = this.configuration.find((option) => option.id === configId)
    const remember = option?.category === 'model' || option?.category === 'thought_level'
    const intent = remember ? beginModelChoice(this.host, providerId) : undefined
    if (!id) {
      const provider = this.catalog().providers.find((provider) => provider.id === providerId)
      const selected = option && resolveDraftConfigValue(provider?.agentId ?? providerId, option, value)
      if (this.creating || this.sending || selected === undefined) {
        if (intent) failModelChoice(intent)
        return
      }
      this.draftConfig.set(configId, selected)
      this.sync()
      for (const option of this.configuration) {
        const selected = this.draftConfig.get(option.id)
        if (selected && resolveDraftConfigValue(provider?.agentId ?? providerId, option, selected) === undefined) this.draftConfig.delete(option.id)
      }
      if (remember) this.rememberModelChoice(this.configuration, providerId, intent)
      return
    }
    const generation = this.generation
    this.configuring = this.configuring.catch(() => {}).then(async () => {
      const result = await this.host.call('agent-chats.configure', { id, configId, value })
      if (remember && isRecord(result) && Array.isArray(result.configOptions)) {
        this.rememberModelChoice(result.configOptions as unknown as AgentConfigOption[], providerId, intent)
      } else if (intent) failModelChoice(intent)
    }).catch((error: unknown) => {
      if (intent) failModelChoice(intent)
      if (generation === this.generation) { this.problem = String(error); this.sync() }
      throw error
    })
    void this.configuring.catch(() => {})
    return this.configuring
  }

  private rememberModelChoice(config: AgentConfigOption[], providerId = this.providerId, intent?: ModelChoiceIntent): void {
    const choice = (category: string): string | null => {
      const option = config.find((candidate) => candidate.category === category)
      const selected = option?.options.find((candidate) => candidate.value === option.currentValue)
      if (!selected && option?.category === 'model') return resolveDraftConfigValue(providerId, option, option.currentValue) ?? null
      return selected && !(selected.value === 'default' && selected.name === 'Agent default') ? selected.value : null
    }
    rememberModelChoice(this.host, { providerId, model: choice('model'), effort: choice('thought_level') }, intent)
  }
  setPermissionMode(mode: PermissionMode): void {
    if (this.providerId === 'codex') this.native.setPermissionMode(mode)
    else { this.permissionMode = mode; this.sync() }
  }

  async ensureThread(workspace?: string): Promise<string> {
    this.providerSelectionChanged = true
    if (this.providerId === 'codex') return this.native.ensureThread(workspace)
    if (this.threadId) return this.threadId
    if (this.creating) return this.creating
    const generation = this.generation
    const providerId = this.providerId
    const provider = this.catalog().providers.find((provider) => provider.id === providerId)
    const agentId = provider?.agentId ?? providerId
    const remoteCodex = agentId === 'codex'
    const saved = rememberedModelDefaults(this.host)?.choices[providerId]
    const modelOption = this.configuration.find((option) => option.category === 'model')
    const explicitModel = modelOption && this.draftConfig.has(modelOption.id)
    const defaultModel = modelOption?.currentValue === 'default'
      && modelOption?.options.some((choice) => choice.value === 'default' && choice.name === 'Agent default')
    const effortOption = this.configuration.find((option) => option.category === 'thought_level')
    const inheritEffort = !explicitModel || (!defaultModel && effortOption?.options.some((choice) => choice.value === saved?.effort))
    const selections = this.configuration.flatMap((option) => {
      const inherited = option.category === 'model' ? saved?.model
        : option.category === 'thought_level' && inheritEffort ? saved?.effort : undefined
      // Concrete values shown in a draft must also configure its first session.
      // Agent default leaves the CLI's model and unselected reasoning unchanged.
      const displayed = remoteCodex || option.category === 'agent' || option.category === 'model' || (modelOption && !defaultModel)
        ? option.currentValue || undefined : undefined
      const displayedDefault = displayed === 'default'
        && option.options.some((choice) => choice.value === displayed && choice.name === 'Agent default')
      const value = this.draftConfig.get(option.id) ?? inherited ?? (displayedDefault ? undefined : displayed)
      if (option.category === 'model' && value === 'default'
        && option.options.some((choice) => choice.value === value && choice.name === 'Agent default')) return []
      return value === undefined ? [] : [{ ...option, currentValue: value }]
    })
    for (const [category, name, value] of [
      ['model', 'Model', explicitModel ? undefined : saved?.model], ['thought_level', 'Reasoning', inheritEffort ? saved?.effort : undefined],
    ] as const) {
      if (value && !selections.some((option) => option.category === category)) {
        selections.push({ id: category, category, name, currentValue: value, options: [{ value, name: value }] })
      }
    }
    // Agent changes can replace the model catalog, and model changes can replace
    // reasoning choices. Configure them in that order regardless of display order.
    const selectionOrder = (option: AgentConfigOption): number => option.category === 'agent' ? 0 : option.category === 'model' ? 1 : 2
    selections.sort((a, b) => selectionOrder(a) - selectionOrder(b))
    const operation = this.host.call('agent-chats.create', { providerId,
      cwd: workspace ?? this.state.session.workspace, permissionMode: this.state.session.permissionMode,
    }).then(async (value) => {
      if (!isRecord(value) || !isRecord(value.summary) || typeof value.summary.id !== 'string') throw new Error('Agent did not create a chat')
      if (!this.disposed && generation === this.generation) {
        this.threadId = value.summary.id
        this.chat = value as unknown as AgentChat
        this.options.persist?.(this.threadId)
      }
      const id = value.summary.id
      let config = (value as unknown as AgentChat).configOptions ?? []
      // Apply explicit and inherited settings before
      // sending. A rejected choice leaves the prompt unsent and the actual options visible.
      for (const selection of selections) {
        const option = config.find((option) => option.category === selection.category)
        const selected = option && resolveDraftConfigValue(agentId, option, selection.currentValue)
        if (!option || selected === undefined) {
          throw new Error(`${selection.name} "${selection.options.find((option) => option.value === selection.currentValue)?.name ?? selection.currentValue}" is unavailable for this agent. Choose another option and send again.`)
        }
        if (option.currentValue === selected) continue
        const response = await this.host.call('agent-chats.configure', { id, configId: option.id, value: selected })
        if (isRecord(response) && Array.isArray(response.configOptions)) config = response.configOptions as unknown as AgentConfigOption[]
      }
      if (!this.disposed && generation === this.generation && this.chat) {
        this.chat = { ...this.chat, configOptions: config, configurationRevision: (this.chat.configurationRevision ?? 0) + 1 }
        this.draftConfig.clear()
      }
      return id
    }).finally(() => {
      if (this.creating === operation) this.creating = undefined
      this.sync()
    })
    this.creating = operation
    this.sync()
    return operation
  }

  private clearPendingPrompt(): void {
    this.pendingPrompt = undefined
    clearTimeout(this.promptTimer)
    this.promptTimer = undefined
  }

  // A dropped reply does not tell us whether the agent started the turn.
  // Wait briefly for its exact local ID, without ever resending the input.
  private checkRecordedTurn(messageId: string, generation: number, lost: Error): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer)
        this.checkDelivery = undefined
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => finish(lost), 1_500)
      this.checkDelivery = () => {
        if (this.disposed || generation !== this.generation) return finish(lost)
        const chat = this.chat
        const row = chat?.activities.findLast(item => item.kind === 'user' && item.id === messageId)
        if (!chat || !row) return
        if (chat.problem) return finish(new Error(chat.problem))
        // A row can be published in "sending" before the provider accepts it.
        if (row.turnId || (!chat.turnId && chat.turn === 'running')) finish()
      }
      this.checkDelivery()
    })
  }

  async send(draft: ClientDraft): Promise<void> {
    this.providerSelectionChanged = true
    if (this.providerId === 'codex') return this.native.send(draft)
    if (!this.state.connected) throw new Error('Wait for this chat to connect before sending')
    if (this.sending || (!this.creating && this.state.turn.tag !== 'idle')) throw new Error('Wait for this agent to finish or stop the turn first')
    const input = agentPromptInput(draft)
    if (!input.length) return
    const generation = this.generation
    const permissionMode = this.state.session.permissionMode
    this.problem = undefined
    const createdAtMs = Date.now()
    const prompt: ActivityItem = { id: `user:local:${crypto.randomUUID()}`, kind: 'user', title: 'You', content: draft.text.trim(),
      images: draft.images, attachments: draft.attachments, createdAtMs,
      timestamp: new Date(createdAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
    if (this.state.remoteLocation && !this.threadId) this.startupPrompt = prompt
    // Show a local prompt at once, as Codex does. The server records it under
    // the same id, so the bubble keeps its place and React key.
    else if (!this.state.remoteLocation) this.pendingPrompt = prompt
    this.sending = true
    this.sync()
    try {
      const id = await this.ensureThread()
      await this.configuring
      const messageId = this.pendingPrompt === prompt ? prompt.id : undefined
      const epoch = this.host.snapshot().connectionEpoch
      await this.host.call('agent-chats.send', { id, input, permissionMode, ...(messageId ? { messageId } : {}) }).catch((error: unknown) => {
        const host = this.host.snapshot()
        if (!messageId || generation !== this.generation || (host.connected && host.connectionEpoch === epoch)
          || !(error instanceof Error) || error.message !== 'connection lost before the harness replied') throw error
        return this.checkRecordedTurn(messageId, generation, error)
      })
      // The RPC can finish just before the next batched chat update. Keep
      // Send disabled across that gap, bounded if publication never arrives.
      if (this.pendingPrompt === prompt && !this.disposed) {
        this.promptTimer = setTimeout(() => {
          this.promptTimer = undefined
          this.sync()
        }, 500)
      }
    } catch (error) {
      if (generation === this.generation) {
        this.problem = error instanceof Error ? error.message : String(error)
        if (!this.chat?.activities.some((item) => item.kind === 'user')) this.startupPrompt = undefined
        if (this.pendingPrompt === prompt) this.clearPendingPrompt()
      }
      throw error
    } finally {
      if (generation === this.generation) this.sending = false
      this.sync()
    }
  }
  steer(draft: ClientDraft): Promise<void> {
    if (this.providerId === 'codex') return this.native.steer(draft)
    if (!this.threadId) return this.send(draft)
    return this.host.call('agent-chats.steer', { id: this.threadId, input: agentPromptInput(draft) }).then(() => {})
  }
  async interrupt(): Promise<void> {
    if (this.providerId === 'codex') return this.native.interrupt()
    if (this.threadId) await this.host.call('agent-chats.cancel', { id: this.threadId })
  }
  newThread(project?: LocalProject | null): void {
    this.cancelChatOpen()
    this.generation++
    this.pendingRestore = undefined
    this.threadId = undefined
    this.chat = undefined
    this.startupPrompt = undefined
    this.clearPendingPrompt()
    this.creating = undefined
    this.sending = false
    this.problem = undefined
    this.requestedState = undefined
    this.draftConfig.clear()
    this.providerSelectionChanged = false
    const defaults = rememberedModelDefaults(this.host)
    if (defaults) this.providerId = defaults.providerId === 'codex' || this.catalog().providers.some((provider) => provider.id === defaults.providerId)
      ? defaults.providerId : 'codex'
    this.configuring = Promise.resolve()
    this.native.newThread(project)
    this.options.persist?.()
    this.sync()
  }
  retargetNewThread(project: LocalProject): boolean {
    if (this.threadId || this.state.turn.tag !== 'idle') return false
    return this.native.retargetNewThread(project)
  }
  setWorkingDirectory(directory: string): boolean {
    if (this.threadId || this.state.turn.tag !== 'idle') return false
    return this.native.setWorkingDirectory?.(directory) ?? false
  }
  async openThread(thread: ThreadSummary): Promise<void> {
    if (thread.id === this.threadId && (this.openingChat || this.sending
      || (this.chat && !this.problem && !this.openProblem && !this.chat.problem && this.chat.remote?.state !== 'disconnected'))) return
    this.cancelChatOpen()
    this.pendingRestore = undefined
    this.providerSelectionChanged = true
    this.startupPrompt = undefined
    this.clearPendingPrompt()
    this.draftConfig.clear()
    this.configuring = Promise.resolve()
    this.generation++
    const generation = this.generation
    this.creating = undefined
    this.sending = false
    this.problem = undefined
    if (!isAgentChatId(thread.id)) {
      this.providerId = 'codex'
      this.threadId = undefined
      this.chat = undefined
      await this.native.openThread(thread)
      this.sync()
      return
    }
    this.providerId = thread.providerId ?? this.catalog().threads.find((candidate) => candidate.id === thread.id)?.providerId ?? 'unknown'
    this.threadId = thread.id
    this.selectedWorkspace = thread.cwd || undefined
    this.permissionMode = undefined
    this.chat = undefined
    const opening = this.openChat(thread.id, generation)
    this.sync()
    if (await opening && !this.disposed && generation === this.generation) this.options.persist?.(thread.id)
  }
  async renameThread(id: string, name: string): Promise<void> {
    if (!isAgentChatId(id)) return this.native.renameThread(id, name)
    await this.host.call('agent-chats.rename', { id, title: name })
  }
  prefetchThread(thread: ThreadSummary): Promise<void> {
    return isAgentChatId(thread.id) ? Promise.resolve() : this.native.prefetchThread(thread)
  }
  loadEarlierActivities(): Promise<void> { return this.providerId === 'codex' ? this.native.loadEarlierActivities() : Promise.resolve() }
  selectProject(project: LocalProject): void { this.newThread(project) }
  saveProject(project: LocalProjectInput): Promise<void> { return this.native.saveProject(project) }
  createWorkspace(project: LocalProjectInput): Promise<void> { return this.native.createWorkspace(project) }
  removeProject(id: string): Promise<void> { return this.native.removeProject(id) }
  async refreshHistory(limit?: number): Promise<void> {
    await Promise.all([this.native.refreshHistory(limit), this.host.call('agent-chats.refresh-history', {})])
  }
  async resolveRequest(id: string | number, result: unknown): Promise<void> {
    if (this.providerId === 'codex') return this.native.resolveRequest(id, result)
    if (this.threadId && this.chat?.requests.some((request) => request.id === id && request.method === 'agent/requestUserInput')) {
      await this.host.call('agent-chats.answer', { id: this.threadId, requestId: String(id), response: result } as import('../../src/shared/protocol.js').JsonValue); return
    }
    if (!this.threadId || !isRecord(result) || typeof result.optionId !== 'string') throw new Error('Choose a permission option')
    await this.host.call('agent-chats.approve', { id: this.threadId, requestId: String(id), optionId: result.optionId })
  }
  resolveProposal(id: string, decision: 'accept' | 'decline'): Promise<void> { return this.native.resolveProposal(id, decision) }
  dispose(): void { this.disposed = true; this.checkDelivery?.(); this.cancelChatOpen(); this.clearPendingPrompt(); this.generation++; this.cleanup.forEach((cleanup) => cleanup()); this.listeners.clear() }
}
