import type {
  AsyncUserInputQuestion,
  ChatAttachment,
  ChatImage,
  RpcNotification,
  TurnInput,
} from '../../../src/shared/protocol.js'
import type { ChatFileChange } from '../chat-surfaces-api.js'

export type FileChangeEntry = ChatFileChange

export interface ActivityItem {
  id: string
  threadId?: string
  turnId?: string
  itemId?: string
  kind: 'user' | 'agent' | 'reasoning' | 'command' | 'tool' | 'file' | 'status'
  title: string
  content: string
  input?: TurnInput[]
  images?: ChatImage[]
  attachments?: ChatAttachment[]
  status?: string
  timestamp: string
  createdAtMs?: number
  durationMs?: number
  continuesTurn?: boolean
  phase?: 'commentary' | 'final_answer'
  delivery?: 'async'
  questions?: AsyncUserInputQuestion[]
  questionAnswers?: string[]
  files?: FileChangeEntry[]
  contentUpdate?: 'append' | 'replace'
}

interface TranscriptIndex {
  length: number
  positions: Map<string, number>
}

const transcriptIndices = new WeakMap<readonly ActivityItem[], TranscriptIndex>()

function transcriptIndex(items: readonly ActivityItem[]): TranscriptIndex {
  const cached = transcriptIndices.get(items)
  // Providers can push prompts directly. Compare row counts, since old
  // transcripts can have an image and its caption under the same ID.
  if (cached?.length === items.length) return cached
  const index = { length: items.length, positions: new Map<string, number>() }
  items.forEach((item, position) => index.positions.set(item.id, position))
  transcriptIndices.set(items, index)
  return index
}

export function findTranscriptActivity(items: readonly ActivityItem[], id: string): ActivityItem | undefined {
  const position = transcriptIndex(items).positions.get(id)
  return position === undefined ? undefined : items[position]
}

// Transfer exclusive ownership to the next snapshot. A fork from an older
// array will rebuild its own index, even after several row replacements.
function transferTranscriptIndex(items: ActivityItem[], next: ActivityItem[], index: TranscriptIndex): void {
  transcriptIndices.delete(items)
  index.length = next.length
  transcriptIndices.set(next, index)
}

export interface ActivityScope {
  threadId?: string
  turnId?: string
  itemId?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/**
 * App Server item IDs are unique only within a turn. The transcript uses one
 * qualified identity for live notifications, cached rows, and replayed
 * history so a row can be updated without being removed and mounted again.
 */
export function activityScope(
  params: RpcNotification['params'],
  itemId?: string,
): ActivityScope {
  const turn = record(params?.turn)
  const item = record(params?.item)
  const threadId = string(params?.threadId) ?? string(turn?.threadId)
  const turnId = string(params?.turnId) ?? string(turn?.id)
  const rawItemId = itemId ?? string(params?.itemId) ?? string(item?.id)
  return {
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(rawItemId ? { itemId: rawItemId } : {}),
  }
}

export function canonicalActivityId(
  kind: ActivityItem['kind'],
  scope: ActivityScope,
  fallback = 'current',
): string {
  const rawItemId = scope.itemId ?? fallback
  const qualified = scope.threadId && scope.turnId
    ? `${scope.threadId}:${scope.turnId}:${rawItemId}`
    : rawItemId
  return `${kind}:${qualified}`
}

function interrupted(status: string | undefined): boolean {
  return Boolean(status && /interrupt|cancel/u.test(status))
}

// Transcripts contain plain protocol data. Compare it directly so replaying
// a chat never allocates escaped copies of command output, patches or images.
function sameStructuredValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (!sameStructuredValue(left[index], right[index])) return false
    }
    return true
  }
  const before = record(left)
  const after = record(right)
  if (!before || !after) return false
  for (const key of Object.keys(before)) {
    const value = Object.hasOwn(after, key) ? after[key] : undefined
    if (!sameStructuredValue(before[key], value)) return false
  }
  // Optional properties with an undefined value disappear on the wire.
  for (const key of Object.keys(after)) {
    if (after[key] !== undefined && !Object.hasOwn(before, key)) return false
  }
  return true
}

function sameTurn(left: ActivityItem, right: ActivityItem): boolean {
  if (!right.turnId) return false
  if (left.threadId && right.threadId && left.threadId !== right.threadId) return false
  return left.turnId === right.turnId || Boolean(right.threadId
    && left.id.startsWith(`${left.kind}:${right.threadId}:${right.turnId}:`))
}

function pendingUserMatches(pending: ActivityItem, incoming: ActivityItem): boolean {
  return pending.kind === 'user' && pending.id.startsWith('user:local:')
    && (!pending.threadId || !incoming.threadId || pending.threadId === incoming.threadId)
    && (!pending.turnId || !incoming.turnId || pending.turnId === incoming.turnId)
    && pending.content.trim() === incoming.content.trim()
    && sameStructuredValue((pending.images ?? []).map((image) => image.url), (incoming.images ?? []).map((image) => image.url))
    && sameStructuredValue((pending.attachments ?? []).map((file) => file.path), (incoming.attachments ?? []).map((file) => file.path))
}

export function sameTranscriptActivities(
  left: readonly ActivityItem[],
  right: readonly ActivityItem[],
): boolean {
  return sameStructuredValue(left, right)
}

/**
 * Applies one item mutation without changing its position in the transcript.
 * Completed snapshots are authoritative. Interrupted snapshots are the one
 * exception: App Server can return a truncated prefix after the user stops a
 * turn, and text already shown to the user must remain in the transcript.
 */
export function mergeTranscriptActivity(
  items: ActivityItem[],
  incoming: ActivityItem,
): ActivityItem[] {
  const { contentUpdate = 'replace', ...activity } = incoming
  const lookup = transcriptIndex(items)
  let index = lookup.positions.get(activity.id) ?? -1
  if (index < 0 && activity.kind === 'user' && activity.itemId) {
    // A local send is already visible before its native userMessage arrives.
    // Acknowledge one pending row; identical messages with native IDs remain
    // separate submissions, even when sent within the same turn.
    index = items.findIndex((item) => pendingUserMatches(item, activity) && sameTurn(item, activity))
    if (index < 0) index = items.findLastIndex((item) => pendingUserMatches(item, activity) && !item.turnId)
  }
  if (index < 0) {
    if (activity.kind === 'user') {
      const continuesTurn = items.some((item) => item.kind === 'user' && sameTurn(item, activity))
      if (continuesTurn) activity.continuesTurn = true
      else {
        // A recovered turn snapshot may deliver the prompt after its output.
        const first = items.findIndex((item) => sameTurn(item, activity))
        if (first >= 0) return [...items.slice(0, first), activity, ...items.slice(first)]
      }
    }
    const next = [...items, activity]
    transferTranscriptIndex(items, next, lookup)
    lookup.positions.set(activity.id, items.length)
    return next
  }

  const previous = items[index]
  if (!previous) return items
  const replacement = interrupted(activity.status)
    && previous.content.startsWith(activity.content)
    && previous.content.length > activity.content.length
      ? previous.content
      : activity.content
  const nextItem: ActivityItem = {
    ...previous,
    ...activity,
    title: contentUpdate === 'append' && previous.title ? previous.title : activity.title,
    timestamp: previous.timestamp || activity.timestamp,
    ...(previous.createdAtMs !== undefined ? { createdAtMs: previous.createdAtMs } : {}),
    content: contentUpdate === 'append'
      ? `${previous.content}${activity.content}`
      : replacement,
  }
  if (previous.content === nextItem.content && sameStructuredValue(previous, nextItem)) return items
  const next = [...items]
  next[index] = nextItem
  if (previous.id === nextItem.id) transferTranscriptIndex(items, next, lookup)
  return next
}

/** Attach an optimistic prompt to the server turn that accepted it. */
export function bindPendingTurn(
  items: ActivityItem[],
  scope: Pick<ActivityScope, 'threadId' | 'turnId'>,
): ActivityItem[] {
  if (!scope.turnId) return items
  const turnId = scope.turnId
  const start = items.findLastIndex((item) => item.kind === 'user' && !item.continuesTurn)
  if (start < 0 || !items[start]?.id.startsWith('user:local:') || items[start]?.turnId) return items
  let changed = false
  const next = items.map((item, index) => {
    if (index < start || item.turnId) return item
    changed = true
    return {
      ...item,
      turnId,
      ...(scope.threadId ? { threadId: scope.threadId } : {}),
    }
  })
  return changed ? next : items
}

export function settleTranscriptTurn(
  items: ActivityItem[],
  turnId: string | undefined,
  status: string,
): ActivityItem[] {
  let changed = false
  const next = items.map((item) => {
    if (
      (turnId && item.turnId !== turnId)
      || (item.status !== 'running' && item.status !== 'streaming')
    ) return item
    changed = true
    return { ...item, status }
  })
  return changed ? next : items
}

function unsettled(item: ActivityItem): boolean {
  return item.status === 'running' || item.status === 'streaming'
}

/**
 * Reconciles replayed history with rows already on screen. Equal rows retain
 * their object identity, while active rows missing from a stale replay remain
 * appended until the server provides a settled snapshot.
 */
export function reconcileTranscriptSnapshot(
  current: ActivityItem[],
  replayed: ActivityItem[],
  preserveUnsettled = false,
): ActivityItem[] {
  if (current === replayed) return current
  const currentById = new Map(current.map((item) => [item.id, item]))
  const next = replayed.map((item) => {
    const previous = currentById.get(item.id)
    return previous && sameStructuredValue(previous, item) ? previous : item
  })
  if (preserveUnsettled) {
    const replayedIds = new Set(replayed.map((item) => item.id))
    next.push(...current.filter((item) => !replayedIds.has(item.id) && unsettled(item)))
  }
  if (next.length === current.length && next.every((item, index) => item === current[index])) {
    return current
  }
  return next
}
