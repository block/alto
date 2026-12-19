import type { HarnessEvent, LocalProject, ThreadSummary, ThreadView } from '../../../src/shared/protocol.js'
import { threadRecencyAt } from '../../../src/shared/protocol.js'
import { recordAt } from './values.js'
import { fileChanges } from './activity-model.js'
import { activityFrom, type ActivityItem } from './activity-presentation.js'

export type HistoryState =
  | { tag: 'ready'; entries: ThreadSummary[] }
  | { tag: 'loading'; entries: ThreadSummary[] }
  | { tag: 'failed'; entries: ThreadSummary[]; problem: string }

export function historyEntries(state: HistoryState): ThreadSummary[] {
  return state.entries
}

export function threadHistoryTitle(
  thread: Pick<ThreadSummary, 'title' | 'preview'>,
): string {
  const explicit = thread.title.trim()
  if (explicit && explicit !== 'Untitled conversation') return explicit
  const preview = thread.preview.split('\n', 1)[0]?.trim() ?? ''
  if (!preview) return explicit || 'Untitled conversation'
  return preview.length > 72 ? `${preview.slice(0, 71).trimEnd()}…` : preview
}

export function withThreadTitle(
  entries: ThreadSummary[],
  threadId: string,
  title: string,
): ThreadSummary[] {
  let changed = false
  const renamed = entries.map((thread) => {
    if (thread.id !== threadId || thread.title === title) return thread
    changed = true
    return { ...thread, title }
  })
  return changed ? renamed : entries
}

export interface ProjectHistoryGroup {
  id: string
  label: string
  project?: LocalProject
  entries: ThreadSummary[]
  updatedAt: number
}

export const PROJECT_PREVIEW_LIMIT = 4
export const OTHER_PROJECT_ID = 'other'

function comparablePath(value: string): string {
  const normalized = value.trim().replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLocaleLowerCase() : normalized
}

// The registry supplies a new project array when folders change. Share its
// normalized roots across lookups without retaining old registry snapshots.
const projectRoots = new WeakMap<LocalProject[], Map<string, LocalProject>>()

export function projectForWorkspace(
  projects: LocalProject[],
  workspace: string,
): LocalProject | undefined {
  if (!projects.length) return
  let roots = projectRoots.get(projects)
  if (!roots) {
    roots = new Map()
    for (const project of projects) {
      for (const root of project.roots) {
        const path = comparablePath(root)
        if (path && !roots.has(path)) roots.set(path, project)
      }
    }
    projectRoots.set(projects, roots)
  }
  // Try the deepest folder first, matching only complete path components.
  let candidate = comparablePath(workspace)
  while (candidate) {
    const project = roots.get(candidate)
    if (project) return project
    const slash = candidate.lastIndexOf('/')
    if (slash < 0) return
    candidate = candidate.slice(0, slash)
  }
}

export function groupThreadsByProject(
  entries: ThreadSummary[],
  projects: LocalProject[],
): ProjectHistoryGroup[] {
  const knownProjects = new Map(projects.map((project) => [project.id, project]))
  const entriesByProject = new Map(projects.map((project) => [project.id, [] as ThreadSummary[]]))
  const other: ThreadSummary[] = []
  for (const thread of entries.toSorted((left, right) => threadRecencyAt(right) - threadRecencyAt(left))) {
    const group = thread.projectId ? entriesByProject.get(thread.projectId) : undefined
    if (group && thread.projectId && knownProjects.has(thread.projectId)) group.push(thread)
    else other.push(thread)
  }

  const groups: ProjectHistoryGroup[] = projects.map((project) => {
    const groupedEntries = entriesByProject.get(project.id) ?? []
    return {
      id: project.id,
      label: project.name,
      project,
      entries: groupedEntries,
      updatedAt: groupedEntries[0] ? threadRecencyAt(groupedEntries[0]) : 0,
    }
  })
  if (other.length) groups.push({
    id: OTHER_PROJECT_ID,
    label: 'Recents',
    entries: other,
    updatedAt: other[0] ? threadRecencyAt(other[0]) : 0,
  })
  return groups
}

export function activitiesFromThread(view: ThreadView, events: readonly HarnessEvent[] = []): ActivityItem[] {
  // Older running hosts omit question metadata from history. The journal still
  // has the original item. Replayed IDs can differ from live call IDs, so also
  // accept an unambiguous text match within the same turn.
  const asyncMessages = new Map<string, ActivityItem>()
  const commands = new Map<string, { command: string; hasOutput: boolean }>()
  for (const event of events) {
    if (event.type !== 'codex.notification' || event.payload.method !== 'item/completed'
      || event.payload.params?.threadId !== view.summary.id) continue
    const item = recordAt(event.payload.params, 'item')
    const turnId = event.payload.params.turnId
    if (item?.type === 'commandExecution' && typeof item.command === 'string'
      && typeof turnId === 'string' && typeof item.id === 'string') {
      // History flattens the command and output into one field. Only
      // recover the invocation from the exact same thread, turn and item.
      commands.set(`${view.summary.id}:${turnId}:${item.id}`, {
        command: item.command, hasOutput: typeof item.aggregatedOutput === 'string' && /\S/.test(item.aggregatedOutput),
      })
    }
    if (item?.delivery !== 'async') continue
    const activity = activityFrom(event.payload)
    if (activity) asyncMessages.set(activity.id, activity)
  }
  // All traces in a message share its timestamp. Format it once and use a
  // fresh local clock for each history load to pick up time zone changes.
  let clock: Intl.DateTimeFormat | undefined
  return view.messages.flatMap((message) => {
    let timestamp = ''
    if (message.createdAt) {
      clock ??= new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' })
      const date = new Date(message.createdAt * 1_000)
      timestamp = Number.isNaN(date.getTime()) ? date.toString() : clock.format(date)
    }
    const candidates = message.role === 'agent' ? [...asyncMessages.values()].filter((item) => (
      item.turnId && message.id.startsWith(view.summary.id + ':' + item.turnId + ':')
      && item.content.trim() === message.text.trim()
    )) : []
    const asyncMessage = asyncMessages.get(message.role + ':' + message.id)
      ?? (candidates.length === 1 ? candidates[0] : undefined)
    if (asyncMessage) message = {
      ...message,
      ...(asyncMessage.delivery ? { delivery: asyncMessage.delivery } : {}),
      ...(asyncMessage.questions ? { questions: asyncMessage.questions } : {}),
    }

    const traceActivities = (traces: NonNullable<typeof message.tracesBefore>): ActivityItem[] => traces.map((trace) => {
      const invocation = trace.kind === 'command' ? commands.get(trace.id) : undefined
      return {
        id: `${trace.kind}:${trace.id}`,
        itemId: trace.id.split(':').at(-1) ?? trace.id,
        kind: trace.kind,
        title: trace.title,
        ...(invocation ? { command: invocation.command } : {}),
        content: invocation && !invocation.hasOutput && trace.text === invocation.command.trim() ? '' : trace.text,
        ...(trace.status ? { status: trace.status } : {}),
        timestamp,
        ...(message.createdAt ? { createdAtMs: message.createdAt * 1_000 } : {}),
      }
    })
    const tracesBefore = traceActivities(message.tracesBefore ?? [])
    const tracesAfter = traceActivities(message.tracesAfter ?? [])
    const activity: ActivityItem = {
      id: `${message.role}:${message.id}`,
      itemId: message.id.split(':').at(-1) ?? message.id,
      kind: message.role,
      title: message.role === 'user' ? 'You' : 'Codex',
      content: message.text,
      ...(message.input ? { input: message.input } : {}),
      ...(message.continuesTurn ? { continuesTurn: true } : {}),
      ...(message.phase ? { phase: message.phase } : {}),
      ...(message.delivery ? { delivery: message.delivery } : {}),
      ...(message.questions ? { questions: message.questions, threadId: view.summary.id } : {}),
      ...(message.images ? { images: message.images } : {}),
      ...(message.attachments ? { attachments: message.attachments } : {}),
      ...(message.durationMs ? { durationMs: message.durationMs } : {}),
      timestamp,
      ...(message.createdAt ? { createdAtMs: message.createdAt * 1_000 } : {}),
    }
    if (!message.fileChanges?.length) return [...tracesBefore, activity, ...tracesAfter]
    return [...tracesBefore, activity, ...tracesAfter, {
      id: `file:${message.id}`,
      itemId: message.id.split(':').at(-1) ?? message.id,
      kind: 'file',
      title: 'Files',
      content: '',
      status: 'completed',
      timestamp,
      ...(message.createdAt ? { createdAtMs: message.createdAt * 1_000 } : {}),
      files: fileChanges({ changes: message.fileChanges }),
    }]
  })
}
