import { isAgentChatId } from '../agent-chats-api.js'
import { parseSourceEditPrompt, sourceEditRequestLabel } from '../source-edit-presentation.js'
import {
  Activity,
  Blocks,
  BookOpen,
  ChevronRight,
  FileDiff,
  FileText,
  Globe,
  ImageIcon,
  ListTree,
  Pencil,
  Search,
  TerminalSquare,
  Users,
  Wrench,
} from 'lucide-react'
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import type { ClientOverlays } from '../../../src/client/plugin-api.js'
import type { ChatImage } from '../../../src/shared/protocol.js'
import { withAsyncQuestionAnswers } from './async-question-model.js'
import { AsyncQuestionRequest } from './async-question.js'
import { ImageLightbox } from './image-lightbox.js'
import type { TurnIntervention } from './turn-intervention.js'
import { ActivityDetails, MessageCopyButton } from './activity-details.js'
import { toolActivityTitle, toolGroupLabel, type ActivityItem } from './activity-presentation.js'
import { MessageMarkdown } from './markdown.js'
import { WorkingShimmer, WorkingShimmerContext } from './working-shimmer.js'
import type { MarkdownCodeBlockProps } from '../markdown-api.js'
import type {
  FileReviewActionProps,
} from '../chat-surfaces-api.js'
import type { ClientSessionService } from '../session-api.js'
import type { FileChangeEntry } from './transcript.js'
export type { FileChangeEntry } from './transcript.js'
export { activityFrom, type ActivityItem } from './activity-presentation.js'
import { summarizeFileChanges } from './activity-model.js'
export { completeLatestTurn, fileChanges, mergeActivity, summarizeFileChanges, type FileChangeSummary } from './activity-model.js'

export const ACTIVITY_REVEAL_EVENT = 'cordis:activity-reveal'
export const INITIAL_VISIBLE_TURNS = 24

export const EARLIER_TURN_BATCH = 24
const STREAM_INITIAL_CHARACTERS = 12
function completeCodePoint(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const previous = text.charCodeAt(end - 1)
  const next = text.charCodeAt(end)
  return previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF
    ? end + 1
    : end
}

export function nextStreamRevealEnd(
  text: string,
  revealed: number,
  elapsedMs: number,
): number {
  const current = Math.max(0, Math.min(revealed, text.length))
  const backlog = text.length - current
  if (backlog <= 0) return text.length

  // Normal deltas arrive at a calm reading pace. Larger bursts accelerate so
  // the animation smooths transport jitter without leaving the UI seconds
  // behind the actual response.
  const charactersPerSecond = Math.min(900, 75 + backlog * 3.5)
  const elapsed = Math.max(8, Math.min(elapsedMs, 80))
  const advance = Math.max(1, Math.round(charactersPerSecond * elapsed / 1_000))
  return completeCodePoint(text, Math.min(text.length, current + advance))
}

function initialStreamText(source: string, streaming: boolean): string {
  if (!streaming || typeof window === 'undefined' || source.length <= STREAM_INITIAL_CHARACTERS) {
    return source
  }
  return source.slice(0, completeCodePoint(source, STREAM_INITIAL_CHARACTERS))
}

// A reply can remount mid-reveal when its turn moves it to another lane.
// Resume from the characters already shown rather than snapping to the end.
// Progress expires quickly so reopening a chat later does not replay it.
const STREAM_REVEAL_PROGRESS_LIMIT = 64
const STREAM_REVEAL_PROGRESS_MS = 500
const streamRevealProgress = new Map<string, { revealed: number; at: number }>()

export function resumedStreamText(
  source: string,
  streaming: boolean,
  revealed: number | undefined,
): string {
  if (revealed === undefined || revealed >= source.length) return initialStreamText(source, streaming)
  return source.slice(0, completeCodePoint(source, Math.max(0, revealed)))
}

function streamRevealResume(key: string | undefined): number | undefined {
  const progress = key === undefined ? undefined : streamRevealProgress.get(key)
  if (!progress || window.performance.now() - progress.at > STREAM_REVEAL_PROGRESS_MS) return undefined
  return progress.revealed
}

function recordStreamReveal(key: string | undefined, revealed: number, total: number): void {
  if (!key) return
  streamRevealProgress.delete(key)
  if (revealed >= total) return
  streamRevealProgress.set(key, { revealed, at: window.performance.now() })
  if (streamRevealProgress.size > STREAM_REVEAL_PROGRESS_LIMIT) {
    streamRevealProgress.delete(streamRevealProgress.keys().next().value!)
  }
}

function useSmoothedStreamText(source: string, streaming: boolean, enabled = true, key?: string): string {
  const [displayed, setDisplayed] = useState(() => (
    typeof window === 'undefined'
      ? source
      : resumedStreamText(source, streaming, streamRevealResume(key))
  ))
  const displayedRef = useRef(displayed)
  const targetRef = useRef(source)
  const frameRef = useRef<number | undefined>(undefined)
  const lastRevealRef = useRef<number>(0)

  const commit = (value: string): void => {
    displayedRef.current = value
    recordStreamReveal(key, value.length, targetRef.current.length)
    setDisplayed(value)
  }

  const cancel = (): void => {
    if (frameRef.current === undefined) return
    window.cancelAnimationFrame(frameRef.current)
    frameRef.current = undefined
  }

  const schedule = (): void => {
    if (frameRef.current !== undefined || displayedRef.current.length >= targetRef.current.length) return
    if (!lastRevealRef.current) lastRevealRef.current = window.performance.now()
    frameRef.current = window.requestAnimationFrame((time) => {
      frameRef.current = undefined
      const target = targetRef.current
      const end = nextStreamRevealEnd(
        target,
        displayedRef.current.length,
        time - lastRevealRef.current,
      )
      lastRevealRef.current = time
      commit(target.slice(0, end))
      schedule()
    })
  }

  useLayoutEffect(() => {
    targetRef.current = source
    if (!enabled) {
      cancel()
      lastRevealRef.current = 0
      if (displayedRef.current !== source) commit(source)
      return
    }
    // Keep draining a buffered final delta after the provider marks the item
    // complete. Snapping to the target makes the last line pop in and changes
    // the turn's height in one frame.
    if (!source.startsWith(displayedRef.current)) {
      cancel()
      lastRevealRef.current = 0
      commit(source)
      return
    }
    recordStreamReveal(key, displayedRef.current.length, source.length)
    schedule()
  }, [enabled, key, source, streaming])

  useEffect(() => () => cancel(), [])
  return displayed
}

export interface StreamingMarkdownParts {
  blocks: readonly string[]
  tail: string
}

interface MarkdownFence {
  marker: '`' | '~'
  length: number
  indentation: number
}

function markdownFence(line: string): MarkdownFence | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
  const fence = match?.[1]
  if (!fence) return undefined
  return {
    marker: fence[0] as '`' | '~',
    length: fence.length,
    indentation: line.indexOf(fence),
  }
}

function closesMarkdownFence(line: string, fence: MarkdownFence): boolean {
  const match = /^ {0,3}(`+|~+)\s*$/u.exec(line)
  return match?.[1]?.[0] === fence.marker && match[1].length >= fence.length
}

const STREAMING_DIRECTIVE_OPENERS = [
  ':codex-file-citation{',
  '::git-stage{',
  '::git-commit{',
  '::git-push{',
  '::git-create-branch{',
  '::git-create-pr{',
] as const

function escapedMarkdownCharacter(source: string, index: number): boolean {
  let slashes = 0
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {
    slashes += 1
  }
  return slashes % 2 === 1
}

function markdownMarkerRun(source: string, index: number, marker: string): number {
  let end = index
  while (source[end] === marker) end += 1
  return end - index
}

function closingMarkdownDelimiter(
  source: string,
  start: number,
  opening: '[' | '(',
  closing: ']' | ')',
): number | undefined {
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    if (escapedMarkdownCharacter(source, index)) continue
    if (opening === '[' && source[index] === '`') {
      const codeEnd = closingCodeSpan(source, index)
      if (codeEnd === undefined) return undefined
      index = codeEnd - 1
      continue
    }
    if (source[index] === opening) depth += 1
    if (source[index] !== closing) continue
    depth -= 1
    if (depth === 0) return index
  }
  return undefined
}

function closingCodeSpan(source: string, start: number): number | undefined {
  const length = markdownMarkerRun(source, start, '`')
  let index = start + length
  while (index < source.length) {
    if (source[index] !== '`' || escapedMarkdownCharacter(source, index)) {
      index += 1
      continue
    }
    const candidateLength = markdownMarkerRun(source, index, '`')
    if (candidateLength === length) return index + candidateLength
    index += candidateLength
  }
  return undefined
}

function closingDirective(source: string, start: number): number | undefined {
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote) {
      if (character === '\\') escaped = true
      else if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'") quote = character
    else if (character === '}') return index + 1
  }
  return undefined
}

type MarkdownLinkScan =
  | { kind: 'complete'; end: number }
  | { kind: 'text'; end: number }
  | { kind: 'incomplete' }

function markdownLink(source: string, start: number): MarkdownLinkScan {
  const labelEnd = closingMarkdownDelimiter(source, start, '[', ']')
  if (labelEnd === undefined || labelEnd + 1 >= source.length) {
    return { kind: 'incomplete' }
  }

  const destinationStart = labelEnd + 1
  const destinationMarker = source[destinationStart]
  if (destinationMarker !== '(' && destinationMarker !== '[') {
    return { kind: 'text', end: destinationStart }
  }

  const destinationEnd = destinationMarker === '('
    ? closingMarkdownDelimiter(source, destinationStart, '(', ')')
    : closingMarkdownDelimiter(source, destinationStart, '[', ']')
  return destinationEnd === undefined
    ? { kind: 'incomplete' }
    : { kind: 'complete', end: destinationEnd + 1 }
}

/**
 * Returns the portion of a growing Markdown tail that cannot change meaning
 * when more text arrives. Incomplete rich constructs stay out of the DOM until
 * their closing delimiter arrives, so internal directives and link syntax
 * never flash as plain text before becoming interactive UI.
 */
export function stableStreamingMarkdownPrefix(source: string): string {
  let index = 0
  let lineStart = 0
  let fence: MarkdownFence | undefined

  while (index < source.length) {
    if (index === lineStart) {
      const newline = source.indexOf('\n', lineStart)
      const lineEnd = newline < 0 ? source.length : newline
      const line = source.slice(lineStart, lineEnd)
      if (fence) {
        if (closesMarkdownFence(line, fence)) fence = undefined
        if (newline < 0) return source
        index = newline + 1
        lineStart = index
        continue
      }
      const opening = markdownFence(line)
      if (opening) {
        fence = opening
        if (newline < 0) return source
        index = newline + 1
        lineStart = index
        continue
      }
    }

    const character = source[index]
    if (character === '\n') {
      index += 1
      lineStart = index
      continue
    }
    if (escapedMarkdownCharacter(source, index)) {
      index += 1
      continue
    }

    if (character === '`') {
      const end = closingCodeSpan(source, index)
      if (end === undefined) return source.slice(0, index)
      index = end
      continue
    }

    const image = character === '!' && source[index + 1] === '['
    if (character === '!' && index + 1 >= source.length) {
      return source.slice(0, index)
    }
    if (character === '[' || image) {
      const start = image ? index + 1 : index
      const link = markdownLink(source, start)
      if (link.kind === 'incomplete') return source.slice(0, index)
      index = link.end
      continue
    }

    if (character === ':') {
      const remaining = source.slice(index)
      if (STREAMING_DIRECTIVE_OPENERS.some((opener) => opener.startsWith(remaining))) {
        return source.slice(0, index)
      }
      const opener = STREAMING_DIRECTIVE_OPENERS.find((candidate) => (
        source.startsWith(candidate, index)
      ))
      if (opener) {
        const end = closingDirective(source, index + opener.length)
        if (end === undefined) return source.slice(0, index)
        index = end
        continue
      }
    }

    index += 1
  }

  return source
}

function opensMarkdownContainer(line: string): boolean {
  return /^ {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u.test(line)
}

/**
 * Splits a growing Markdown response into completed blocks and one mutable
 * tail. Completed blocks never need to be parsed again, so streaming cost is
 * proportional to the current block instead of the full response prefix.
 * Lists and blockquotes stay together until a following unindented block
 * confirms their end; their blank lines and fences are not safe boundaries.
 */
export class StreamingMarkdownBuffer {
  private source = ''
  private blocks: string[] = []
  private blockStart = 0
  private scanStart = 0
  private fence?: MarkdownFence
  private container = false
  private containerBlankEnd?: number

  update(source: string, stabilize = false): StreamingMarkdownParts {
    if (!source.startsWith(this.source)) this.reset()
    this.source = source

    const visibleEnd = stabilize
      ? this.blockStart + stableStreamingMarkdownPrefix(source.slice(this.blockStart)).length
      : source.length
    let lineStart = this.scanStart
    while (lineStart < visibleEnd) {
      const newline = source.indexOf('\n', lineStart)
      if (newline < 0 || newline >= visibleEnd) break
      const line = source.slice(lineStart, newline)
      const blank = !line.trim()
      const containerStart = opensMarkdownContainer(line)
      if (this.containerBlankEnd !== undefined && !blank) {
        if (!/^[ \t]/u.test(line) && !containerStart) {
          this.commit(this.containerBlankEnd)
          this.container = false
        }
        delete this.containerBlankEnd
      }
      if (this.fence) {
        // An outdented fence can end the container and open a new root fence.
        // Keep that ambiguous boundary in the tail rather than splitting it.
        if (
          closesMarkdownFence(line, this.fence)
          && (!this.container || line.indexOf(this.fence.marker) >= this.fence.indentation)
        ) {
          delete this.fence
          if (!this.container) this.commit(newline + 1)
        }
      } else {
        if (containerStart) this.container = true
        const opening = markdownFence(line)
        if (opening) this.fence = opening
        else if (blank) {
          if (this.container) this.containerBlankEnd = newline + 1
          else this.commit(newline + 1)
        }
      }
      lineStart = newline + 1
      this.scanStart = lineStart
    }

    return {
      blocks: this.blocks,
      tail: source.slice(this.blockStart, visibleEnd),
    }
  }

  private commit(end: number): void {
    if (end <= this.blockStart) return
    const block = this.source.slice(this.blockStart, end)
    if (block.trim()) this.blocks = [...this.blocks, block]
    this.blockStart = end
  }

  private reset(): void {
    this.source = ''
    this.blocks = []
    this.blockStart = 0
    this.scanStart = 0
    delete this.fence
    this.container = false
    delete this.containerBlankEnd
  }
}

export function initialVisibleTurnStart(
  turnCount: number,
  visibleTurns = INITIAL_VISIBLE_TURNS,
): number {
  return Math.max(0, turnCount - Math.max(1, visibleTurns))
}

export function formatDuration(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1_000))
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (!minutes) return `${seconds}s`
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`
}

function sameActivityItems(
  left: readonly ActivityItem[],
  right: readonly ActivityItem[],
): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

export function activityTurns(
  items: ActivityItem[],
  previous: readonly ActivityItem[][] = [],
): ActivityItem[][] {
  const turns: ActivityItem[][] = []
  let currentTurnId: string | undefined
  for (const item of items) {
    const startsPrompt = item.kind === 'user' && !item.continuesTurn
    const startsServerTurn = Boolean(
      item.turnId && currentTurnId && item.turnId !== currentTurnId,
    )
    if (startsPrompt || startsServerTurn || turns.length === 0) turns.push([item])
    else turns.at(-1)?.push(item)
    if (item.turnId) currentTurnId = item.turnId
  }
  const previousById = new Map(previous.flatMap((turn) => (
    turn[0] ? [[turn[0].id, turn] as const] : []
  )))
  return turns.map((turn) => {
    const prior = turn[0] ? previousById.get(turn[0].id) : undefined
    return prior && sameActivityItems(prior, turn) ? prior : turn
  })
}

export type ActivityWorkEntry =
  | { kind: 'activity'; item: ActivityItem }
  | { kind: 'tool-group'; items: ActivityItem[] }

export function groupToolActivities(
  items: ActivityItem[],
): ActivityWorkEntry[] {
  const entries: ActivityWorkEntry[] = []
  let tools: ActivityItem[] = []
  const flushTools = (): void => {
    if (!tools.length) return
    entries.push({ kind: 'tool-group', items: tools })
    tools = []
  }
  for (const item of items) {
    if (item.kind === 'command' || item.kind === 'tool') {
      tools.push(item)
      continue
    }
    flushTools()
    entries.push({ kind: 'activity', item })
  }
  flushTools()
  return entries
}

function toolIcon(title: string, command: boolean) {
  if (/^Searched the web|^Used the browser/i.test(title)) return Globe
  if (/^Search/i.test(title)) return Search
  if (/^Edit/i.test(title)) return Pencil
  if (/^Read/i.test(title)) return BookOpen
  if (/^Viewed an image/i.test(title)) return ImageIcon
  if (command || title === 'Ran a command' || title === 'Ran JavaScript') return TerminalSquare
  if (title === 'Used Cordis') return Blocks
  if (/\bsubagents?\b|^Agent coordination/i.test(title)) return Users
  return Wrench
}

function hasToolDetails(item: ActivityItem): boolean {
  return Boolean(item.command || /\S/.test(item.content) || item.images?.length || item.attachments?.length)
}

function ToolHeading({
  label, item, group = false, preview, active, expanded, onToggle,
}: {
  label: string
  item?: ActivityItem | undefined
  group?: boolean
  preview?: string | undefined
  active: boolean
  expanded: boolean
  onToggle?: (() => void) | undefined
}): ReactNode {
  const Icon = item ? toolIcon(label, item.kind === 'command') : ListTree
  const title = preview ?? (label.length > 28 ? label : undefined)
  const className = group ? 'activity-tool-group-summary activity-working-trace' : 'activity-tool-heading'
  const labelClass = group ? `activity-tool-group-label${active ? ' activity-active-trace' : ''}` : 'activity-title'
  const status = item?.status
  const children = (
    <>
      <Icon size={14} aria-hidden="true" />
      <WorkingShimmer className={labelClass} active={active}>{label}</WorkingShimmer>
      {status === 'failed' || status === 'error'
        ? <span className="activity-tool-failure">Failed</span>
        : status === 'cancelled' || status === 'canceled' || status === 'interrupted'
          ? <span className="activity-tool-stopped">Stopped</span>
          : null}
      {onToggle && <ChevronRight className={expanded ? 'rotated' : ''} size={14} aria-hidden="true" />}
      {!expanded && preview && <span className="activity-tool-preview">{preview}</span>}
    </>
  )
  return onToggle ? (
    <button className={className} type="button" title={title} aria-expanded={expanded} onClick={onToggle}>
      {children}
    </button>
  ) : <div className={className} title={title}>{children}</div>
}

function ChangeCount({ additions, deletions }: { additions: number; deletions: number }): ReactNode {
  return (
    <span className="file-change-counts" aria-label={`${additions} additions, ${deletions} deletions`}>
      <span className="file-change-additions">+{additions}</span>
      <span className="file-change-deletions">−{deletions}</span>
    </span>
  )
}

function displayFileChangePath(path: string, workspace?: string): string {
  const root = workspace?.replace(/\/+$/u, '')
  return root && path.startsWith(`${root}/`)
    ? path.slice(root.length + 1)
    : path
}

function FileChangeCard({
  item,
  codeBlock,
  reviewAction: ReviewAction,
  session,
}: {
  item: ActivityItem
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
  reviewAction?: ComponentType<FileReviewActionProps> | undefined
  session?: ClientSessionService | undefined
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const files = item.files ?? []
  const summaries = summarizeFileChanges(files)
  const workspace = session?.snapshot().session.workspace
  const additions = summaries.reduce((sum, file) => sum + file.additions, 0)
  const deletions = summaries.reduce((sum, file) => sum + file.deletions, 0)
  const label = summaries.length === 1
    ? 'Edited 1 file'
    : summaries.length > 1
      ? `Edited ${summaries.length} files`
      : item.status === 'running'
        ? 'Editing files'
        : 'Files updated'

  return (
    <article className={`file-change-card${expanded ? ' is-expanded' : ''}`} data-activity-id={item.id}>
      <header className="file-change-summary">
        <button
          className="file-change-disclosure"
          type="button"
          title={expanded ? 'Hide changed files' : 'Show changed files'}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="file-change-icon"><FileDiff size={15} /></span>
          <span className="file-change-heading">
            <strong>{label}</strong>
            {files.length > 0 && <ChangeCount additions={additions} deletions={deletions} />}
          </span>
          {summaries.length > 0 && <ChevronRight className="file-change-chevron" size={14} />}
        </button>
        {files.length > 0 && (
          ReviewAction && session
            ? <ReviewAction activityId={item.id} files={files} session={session} />
            : (
              <button
                className="file-change-review"
                type="button"
                aria-expanded={reviewing}
                onClick={() => {
                  setExpanded(true)
                  setReviewing((value) => !value)
                }}
              >
                {reviewing ? 'Hide diff' : 'Review'}
              </button>
            )
        )}
      </header>
      {expanded && summaries.length > 0 ? (
        <div className="file-change-files">
          {summaries.map((file) => (
            <div className="file-change-entry" key={file.path}>
              <div className="file-change-row">
                <span className="file-change-path" title={file.path}>
                  {displayFileChangePath(file.path, workspace)}
                </span>
                <ChangeCount additions={file.additions} deletions={file.deletions} />
              </div>
              {!ReviewAction && reviewing && file.changes.map((change, index) => (
                change.diff
                  ? <DiffView diff={change.diff} codeBlock={codeBlock} key={`${change.path}:${index}`} />
                  : null
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </article>
  )
}

export function DiffView({
  diff,
  codeBlock: CodeBlock,
}: {
  diff: string
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
}): ReactNode {
  if (CodeBlock) {
    return (
      <div className="file-change-diff-view">
        <CodeBlock code={diff} language="diff" />
      </div>
    )
  }

  return (
    <pre className="file-change-diff">
      {diff.split('\n').map((line, index) => {
        const kind = line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
          ? 'meta'
          : line.startsWith('+')
            ? 'addition'
            : line.startsWith('-')
              ? 'deletion'
              : 'context'
        return <span className={`file-change-diff-${kind}`} key={`${index}:${line}`}>{line}{'\n'}</span>
      })}
    </pre>
  )
}

const MemoizedMessageMarkdown = memo(MessageMarkdown)

function blockHasMarkdownHeader(source: string): boolean {
  let fence: string | undefined
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trimStart()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!fence) fence = marker[0]!.repeat(marker.length)
      else if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') fence = undefined
      continue
    }
    if (fence) continue
    if (/^(?:#{1,6}\s+\S|\*\*[^*\n]+?\*\*\s*$)/.test(trimmed)) return true
  }
  return false
}

function BufferedMessageMarkdown({
  source,
  stabilize,
  codeBlock,
}: {
  source: string
  stabilize: boolean
  codeBlock?: ComponentType<MarkdownCodeBlockProps> | undefined
}): ReactNode {
  const buffer = useRef<StreamingMarkdownBuffer | null>(null)
  if (!buffer.current) buffer.current = new StreamingMarkdownBuffer()
  const parts = buffer.current.update(source, stabilize)
  const shimmerMode = useContext(WorkingShimmerContext)
  const allBlocks = parts.tail ? [...parts.blocks, parts.tail] : parts.blocks
  let latestHeaderBlockIndex = -1
  if (shimmerMode === 'latest-header') {
    for (let index = 0; index < allBlocks.length; index += 1) {
      if (blockHasMarkdownHeader(allBlocks[index]!)) latestHeaderBlockIndex = index
    }
  }

  return (
    <div className="activity-streaming-markdown">
      {allBlocks.map((block, index) => {
        const rendered = (
          <MemoizedMessageMarkdown
            source={block}
            key={`block:${index}`}
            {...(codeBlock ? { codeBlock } : {})}
          />
        )
        // Keep the same block mounted across tab switches. Remounting would
        // discard the browser's remembered height for content-visibility.
        let blockShimmer = shimmerMode
        if (shimmerMode === 'latest-header') {
          blockShimmer = latestHeaderBlockIndex === -1 || (index === latestHeaderBlockIndex && 'latest-header')
        }
        return (
          <WorkingShimmerContext.Provider value={blockShimmer} key={`block:${index}`}>
            {rendered}
          </WorkingShimmerContext.Provider>
        )
      })}
    </div>
  )
}

export function shouldObserveActivityHeight(
  kind: ActivityItem['kind'],
  visible: boolean,
  animating: boolean,
): boolean {
  return kind === 'agent' && visible && animating
}

export function ActivityCard({
  item,
  markdown = true,
  showMeta = true,
  compact = false,
  singleTool = false,
  copyMessage = true,
  questionWorking = false,
  activeTrace = false,
  codeBlock,
  reviewAction,
  session,
  onOpenImage,
  visible = true,
}: {
  item: ActivityItem
  markdown?: boolean
  showMeta?: boolean
  compact?: boolean
  singleTool?: boolean
  copyMessage?: boolean
  questionWorking?: boolean
  activeTrace?: boolean
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
  reviewAction?: ComponentType<FileReviewActionProps> | undefined
  session?: ClientSessionService | undefined
  onOpenImage?: ((images: readonly ChatImage[], index: number, trigger: HTMLElement) => void) | undefined
  visible?: boolean
}): ReactNode {
  // Opening a lone tool goes straight to its details. If another tool
  // arrives, keep that first row open and preserve its scroll position.
  const [expanded, setExpanded] = useState(singleTool)
  const tool = item.kind === 'command' || item.kind === 'tool'
  const collapsible = tool && !compact && hasToolDetails(item)
  const conversational = item.kind === 'user' || item.kind === 'agent'
  const prose = conversational || item.kind === 'reasoning'
  const showContent = !tool || (collapsible && (singleTool || expanded))
  const streaming = item.kind === 'agent' && item.status === 'streaming'
  // Some history entries retain only question metadata, without message text.
  const content = item.delivery === 'async' && !item.content.trim()
    ? item.questions?.map((question) => question.title).join('\n\n') ?? item.content
    : item.content
  const sourceEdit = useMemo(
    () => item.kind === 'user' ? parseSourceEditPrompt(item.content) : undefined,
    [item.kind, item.content],
  )
  const displayedContent = useSmoothedStreamText(
    content,
    streaming,
    visible,
    item.kind === 'agent' ? item.id : undefined,
  )
  const revealing = item.kind === 'agent' && displayedContent !== content
  const animating = streaming || revealing
  const articleRef = useRef<HTMLElement>(null)
  const questionSession = item.delivery === 'async' && ((item.questionAnswers && isAgentChatId(item.threadId ?? '')) || item.questions?.some((question) => question.options?.length))
    ? session
    : undefined
  const workingTrace = item.kind === 'reasoning' || item.kind === 'command' || item.kind === 'tool'
  const messageSubject = item.kind === 'user'
    ? 'prompt'
    : item.kind === 'agent'
      ? 'reply'
      : undefined
  const showMessageActions = copyMessage && messageSubject !== undefined && !animating
    && Boolean(item.timestamp || content)
  const copyable = showMessageActions && Boolean(content)

  useLayoutEffect(() => {
    const article = articleRef.current
    if (!article || questionSession) return
    if (!shouldObserveActivityHeight(item.kind, visible, animating)) return
    let width: number | undefined
    let floor = 0
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      // Stabilize partial Markdown only at the width where it was measured.
      // Let the next observation measure the natural height after a reflow.
      const resized = width !== undefined && width !== entry.contentRect.width
      width = entry.contentRect.width
      if (resized) {
        floor = 0
        article.style.removeProperty('min-height')
        return
      }
      const height = Math.ceil(entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height)
      if (height <= floor) return
      floor = height
      article.style.minHeight = `${height}px`
    })
    observer.observe(article)
    return () => {
      observer.disconnect()
      article.style.removeProperty('min-height')
    }
  }, [animating, item.kind, questionSession, visible])

  if (item.kind === 'file') {
    // File patches can arrive repeatedly throughout a turn. The completed turn
    // renders one aggregate review card after all of them have settled.
    return null
  }
  return (
    <article ref={articleRef} className={`activity-card activity-${item.kind}${sourceEdit ? ' activity-source-edit' : ''}${item.phase ? ` activity-agent-${item.phase}` : ''}${animating ? ' activity-streaming' : ''}${workingTrace ? ' activity-working-trace' : ''}${activeTrace ? ' activity-active-trace' : ''}`} data-activity-id={singleTool ? undefined : item.id}>
      {showMeta && item.kind === 'agent' && item.durationMs && (
        <div className="activity-response-meta">
          <span>Worked for {formatDuration(item.durationMs)}</span>
          <ChevronRight size={14} />
        </div>
      )}
      {tool && !singleTool && (
        <header>
          <ToolHeading
            label={toolActivityTitle(item.title)}
            item={item}
            active={activeTrace && visible}
            expanded={expanded}
            onToggle={collapsible ? () => setExpanded((value) => !value) : undefined}
          />
        </header>
      )}
      {item.kind === 'status' && (
        <header>
          <span className="activity-icon"><Activity size={15} aria-hidden="true" /></span>
          <span className="activity-title">{item.title}</span>
        </header>
      )}
      {showContent && (
        <>
          {item.images && item.images.length > 0 && (
            <div className="activity-images">
              {item.images.map((image, index) => {
                const label = image.name.trim() || 'Sent image'
                return (
                  <button
                    className="activity-image-trigger"
                    type="button"
                    aria-label={`Enlarge ${label}`}
                    title={`Enlarge ${label}`}
                    onClick={(event) => onOpenImage?.(item.images!, index, event.currentTarget)}
                    key={`${image.name}:${index}`}
                  >
                    <img src={image.url} alt={image.name} />
                  </button>
                )
              })}
            </div>
          )}
          {item.attachments && item.attachments.length > 0 && (
            <div className="activity-attachments" aria-label="Attached files">
              {item.attachments.map((attachment, index) => (
                <span title={attachment.path} key={`${attachment.path}:${index}`}>
                  <FileText size={14} strokeWidth={1.6} />
                  <span>{attachment.name}</span>
                </span>
              ))}
            </div>
          )}
          {questionSession
            ? <AsyncQuestionRequest item={item} session={questionSession} activeTurn={questionWorking} />
            : sourceEdit ? (
              <div className="activity-source-edit-note">
                <div className="activity-source-edit-label">
                  <Pencil size={14} strokeWidth={1.6} aria-hidden="true" />
                  <span title={sourceEdit.path}>{sourceEditRequestLabel(sourceEdit)}</span>
                </div>
                <p title={sourceEdit.instruction}>{sourceEdit.instruction}</p>
              </div>
            ) : item.kind === 'command' || item.kind === 'tool' ? (
              <ActivityDetails kind={item.kind} content={content} command={item.command} />
            ) : displayedContent && (
            prose && markdown
              ? (
                  <WorkingShimmerContext.Provider
                    value={activeTrace && visible
                      ? (item.kind === 'reasoning' ? 'latest-header' : true)
                      : false}
                  >
                    <BufferedMessageMarkdown
                      source={displayedContent}
                      stabilize={animating}
                      {...(codeBlock ? { codeBlock } : {})}
                    />
                  </WorkingShimmerContext.Provider>
                )
              : <pre className="activity-content">{displayedContent}</pre>
          )}
        </>
      )}
      {showMessageActions && (
        <div className="activity-message-actions">
          {item.timestamp && <span className="activity-message-timestamp">{item.timestamp}</span>}
          {copyable && messageSubject && (
            <MessageCopyButton content={content} subject={messageSubject} />
          )}
        </div>
      )}
    </article>
  )
}

const MemoizedActivityCard = memo(ActivityCard)

function ToolActivityGroup({
  items,
  markdown,
  activeTraceId,
  codeBlock,
  visible,
}: {
  items: ActivityItem[]
  markdown: boolean
  activeTraceId?: string | undefined
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
  visible: boolean
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const single = items.length === 1 ? items[0] : undefined
  const expandable = !single || hasToolDetails(single)
  const titles = [...new Set(items.map((item) => toolActivityTitle(item.title)))]
  const label = toolGroupLabel(titles, items.length)
  const groupActive = activeTraceId !== undefined
    && items.some((item) => item.id === activeTraceId)
  return (
    <section
      className="activity-tool-group"
      data-activity-id={single?.id}
      data-first-tool={single ? undefined : items[0]?.id}
      data-last-tool={single ? undefined : items.at(-1)?.id}
    >
      <ToolHeading
        group
        label={label}
        preview={items.length > 2 && titles.length > 1 ? titles.join(' · ') : undefined}
        item={single}
        active={groupActive && visible && (!expanded || Boolean(single))}
        expanded={expanded}
        onToggle={expandable ? () => setExpanded((value) => !value) : undefined}
      />
      {expanded && expandable && (
        <div className={`activity-tool-group-items${single ? ' is-single' : ''}`}>
          {items.map((item) => (
            <MemoizedActivityCard
              item={item}
              markdown={markdown}
              activeTrace={!single && item.id === activeTraceId}
              singleTool={Boolean(single)}
              codeBlock={codeBlock}
              visible={visible}
              key={item.id}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function sameToolActivityGroup(
  left: Parameters<typeof ToolActivityGroup>[0],
  right: Parameters<typeof ToolActivityGroup>[0],
): boolean {
  return left.markdown === right.markdown
    && left.activeTraceId === right.activeTraceId
    && left.codeBlock === right.codeBlock
    && left.visible === right.visible
    && sameActivityItems(left.items, right.items)
}

const MemoizedToolActivityGroup = memo(ToolActivityGroup, sameToolActivityGroup)

function WorkingDuration({ startedAt, visible }: { startedAt: number; visible: boolean }): ReactNode {
  const [elapsed, setElapsed] = useState(() => Math.max(1_000, Date.now() - startedAt))

  useEffect(() => {
    if (!visible) return
    const update = (): void => setElapsed(Math.max(1_000, Date.now() - startedAt))
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [startedAt, visible])

  return <>Working for {formatDuration(elapsed)}</>
}

function completedTurnFileChange(items: readonly ActivityItem[]): ActivityItem | undefined {
  const fileItems = items.filter((item) => item.kind === 'file' && item.files?.length)
  const first = fileItems[0]
  const last = fileItems.at(-1)
  if (!first || !last) return undefined
  const threadId = fileItems.findLast((item) => item.threadId)?.threadId
  const turnId = fileItems.findLast((item) => item.turnId)?.turnId

  return {
    id: `file-summary:${threadId ?? 'local'}:${turnId ?? first.id}`,
    kind: 'file',
    title: 'Files',
    content: '',
    status: 'completed',
    timestamp: last.timestamp,
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {}),
    files: fileItems.flatMap((item) => item.files ?? []),
  }
}

function completedLogicalTurnFiles(
  turns: readonly ActivityItem[][],
  turnIndex: number,
): ActivityItem[] | undefined {
  const turn = turns[turnIndex]
  const hasFinalAnswer = turn?.some((item) => (
    item.kind === 'agent' && item.delivery !== 'async' && (item.phase === 'final_answer' || Boolean(item.durationMs))
  ))
  if (!turn || !hasFinalAnswer) return undefined

  let start = turnIndex
  while (start > 0) {
    if (turns[start]?.some((item) => item.kind === 'user' && !item.continuesTurn)) break
    const previous = turns[start - 1]
    if (previous?.some((item) => (
      item.kind === 'agent' && item.delivery !== 'async' && (item.phase === 'final_answer' || Boolean(item.durationMs))
    ))) break
    start -= 1
  }

  return turns.slice(start, turnIndex + 1).flatMap((segment) => (
    segment.filter((item) => item.kind === 'file')
  ))
}

function turnSequence(items: readonly ActivityItem[]): ActivityItem[] {
  return items.filter((item) => (
    (item.kind !== 'user' || item.continuesTurn)
    && !(
      (item.kind === 'agent' || item.kind === 'reasoning')
      && !item.content.trim()
      && !item.images?.length
      && !item.questions?.length
    )
  ))
}

/**
 * Replies rendered in the turn's final lane. App Server identifies final
 * answers when their item starts, so they mount in their permanent lane
 * immediately. ACP agents report no phase; Alto marks the final reply only
 * when the turn completes. While the turn runs, the trailing unphased reply
 * is treated as final so completion does not move the text being read into
 * another container, which would remount it mid-reveal. It returns to the
 * work lane if a tool call or other activity follows it.
 */
export function turnFinalAgents(
  items: readonly ActivityItem[],
  active: boolean,
): ActivityItem[] {
  const phased = items.filter((item) => (
    item.kind === 'agent' && item.delivery !== 'async' && item.phase === 'final_answer'
  ))
  if (phased.length) return phased
  const legacy = items.findLast((item) => item.kind === 'agent' && item.delivery !== 'async' && item.durationMs)
  if (legacy) return [legacy]
  if (!active) return []
  const trailing = turnSequence(items).at(-1)
  return trailing?.kind === 'agent' && trailing.delivery !== 'async' && !trailing.phase
    ? [trailing]
    : []
}

function ActivityTurn({
  items,
  markdown,
  active,
  waitingFor,
  activeLabel,
  latest,
  codeBlock,
  reviewAction,
  session,
  completedFileItems,
  onOpenImage,
  visible,
}: {
  items: ActivityItem[]
  markdown: boolean
  active: boolean
  waitingFor?: TurnIntervention | undefined
  activeLabel?: ReactNode
  latest: boolean
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
  reviewAction?: ComponentType<FileReviewActionProps> | undefined
  session?: ClientSessionService | undefined
  completedFileItems?: ActivityItem[] | undefined
  onOpenImage?: ((images: readonly ChatImage[], index: number, trigger: HTMLElement) => void) | undefined
  visible: boolean
}): ReactNode {
  const phasedFinalAgents = items.filter((item) => (
    item.kind === 'agent' && item.delivery !== 'async' && item.phase === 'final_answer'
  ))
  const finalAgents = turnFinalAgents(items, active)
  // A question can be the last thing an agent sends before the next prompt.
  // Until there is a separate final answer, its preceding prose is still the
  // response to read, even when the turn's tool and reasoning details fold.
  const preserveQuestionContext = phasedFinalAgents.length === 0 && items.some((item) => (
    item.kind === 'agent' && item.delivery === 'async' && item.questions?.length
  ))
  const finalAgentIds = new Set(finalAgents.map((item) => item.id))
  const finalAgent = finalAgents.at(-1)
  const completed = Boolean(finalAgent?.durationMs)
  const stopped = !active && finalAgents.length === 0 && !items.some((item) => item.delivery === 'async')
  const [expanded, setExpanded] = useState(active || latest || stopped)
  const previous = useRef({ active, latest })

  useLayoutEffect(() => {
    if (active || stopped) setExpanded(true)
    else if (previous.current.latest && !latest) {
      setExpanded(false)
    } else if (!previous.current.latest && latest && !stopped) {
      setExpanded(true)
    }
    previous.current = { active, latest }
  }, [active, latest, stopped])

  const prompts = items.filter((item) => item.kind === 'user' && !item.continuesTurn)
  const fallbackStartedAt = useRef(Date.now())
  const startedAt = prompts[0]?.createdAtMs ?? fallbackStartedAt.current
  // Questions stay between the work that preceded and followed them, even
  // after their answers arrive or work folds.
  const sequence = turnSequence(items)
  const workSequence = sequence.filter((item) => !finalAgentIds.has(item.id))
  const finalSequence = sequence.filter((item) => finalAgentIds.has(item.id))
  const completedFileChange = active || !completedFileItems
    ? undefined
    : completedTurnFileChange(completedFileItems)
  // Split work at questions and user replies so collapsing the details never
  // changes their order or remounts a question's selected answer.
  const workSections: Array<
    | { kind: 'work'; items: ActivityItem[] }
    | { kind: 'question' | 'continuation'; item: ActivityItem }
  > = []
  for (const item of workSequence) {
    if (item.delivery === 'async' && item.questions?.length) {
      workSections.push({ kind: 'question', item })
    } else if (item.kind === 'user' && item.continuesTurn) {
      workSections.push({ kind: 'continuation', item })
    } else {
      const previousSection = workSections.at(-1)
      if (previousSection?.kind === 'work') previousSection.items.push(item)
      else workSections.push({ kind: 'work', items: [item] })
    }
  }
  const expandable = workSections.some((section) => section.kind === 'work')
  const working = active && !waitingFor
  const liveTrace = working
    ? workSequence.findLast((item) => (
        (item.kind === 'reasoning' || item.kind === 'command' || item.kind === 'tool')
        && (item.status === 'running' || item.status === 'streaming' || item.status === 'in_progress' || item.status === 'inProgress')
      ))
    : undefined
  // Tool completion and the next server event arrive separately. Keep the
  // newest work row active during that gap so the shimmer reflects the turn's
  // state instead of blinking off between events.
  const activeTrace = working
    ? liveTrace ?? workSequence.findLast((item) => (
        item.kind === 'reasoning' || item.kind === 'command' || item.kind === 'tool'
      ))
    : undefined
  const activeTraceId = activeTrace?.id
  const hasLiveTrace = activeTraceId !== undefined
  // Group boundaries depend only on arrival order. A running item may change
  // appearance, but completion never reparents it into a different row.
  const summary = completed && finalAgent?.durationMs
    ? `Worked for ${formatDuration(finalAgent.durationMs)}`
    : stopped
      ? 'Stopped'
      : 'Details'

  return (
    <section
      className={`activity-turn ${active ? 'activity-turn-running' : 'activity-turn-completed'}${latest ? ' activity-turn-latest' : ''}${stopped ? ' activity-turn-stopped' : ''}${hasLiveTrace ? ' activity-turn-live-trace' : ''}`}
      {...(prompts[0] ? { 'data-turn-prompt-id': prompts[0].id } : {})}
    >
      {prompts.map((item) => <MemoizedActivityCard item={item} markdown={markdown} codeBlock={codeBlock} onOpenImage={onOpenImage} visible={visible} key={item.id} />)}
      <button
        className={`activity-turn-summary${active || !expandable ? ' activity-turn-summary-static' : ''}`}
        type="button"
        aria-expanded={expandable ? expanded : undefined}
        aria-disabled={active || !expandable}
        tabIndex={active || !expandable ? -1 : 0}
        onClick={() => {
          if (!active && expandable) setExpanded((value) => !value)
        }}
      >
        <span className="activity-turn-label">
          {active && activeLabel ? activeLabel : <span>{active
            ? waitingFor
              ? waitingFor === 'approval' ? 'Waiting for approval' : 'Waiting for your reply'
              : <WorkingDuration startedAt={startedAt} visible={visible} />
            : summary}</span>}
        </span>
        {!active && expandable && (
          <ChevronRight size={15} className={expanded ? 'rotated' : ''} />
        )}
      </button>
      {workSections.map((section) => section.kind === 'work'
        ? (expanded || preserveQuestionContext && section.items.some((item) => item.kind === 'agent')) && (
          <div className="activity-turn-work" key={`work:${section.items[0]!.id}`}>
            {groupToolActivities(section.items.filter((item) => expanded || item.kind === 'agent')).map((entry) => (
              entry.kind === 'tool-group'
                ? (
                    <MemoizedToolActivityGroup
                      items={entry.items}
                      markdown={markdown}
                      activeTraceId={activeTraceId}
                      codeBlock={codeBlock}
                      visible={visible}
                      key={`tool-group:${entry.items[0]?.id ?? 'empty'}`}
                    />
                  )
                : (
                    <MemoizedActivityCard
                      visible={visible}
                      item={entry.item}
                      markdown={markdown}
                      compact={entry.item.kind !== 'user'}
                      showMeta={false}
                      copyMessage={entry.item.kind === 'user' || entry.item.kind === 'agent'}
                      activeTrace={entry.item.id === activeTraceId}
                      codeBlock={codeBlock}
                      reviewAction={reviewAction}
                      session={session}
                      onOpenImage={onOpenImage}
                      key={entry.item.id}
                    />
                  )
            ))}
          </div>
        )
        : (
          <div className={section.kind === 'question' ? 'activity-turn-final' : 'activity-turn-continuations'} key={section.item.id}>
            <MemoizedActivityCard
              visible={visible}
              item={section.item}
              markdown={markdown}
              compact={section.kind === 'question'}
              questionWorking={section.kind === 'question' && working}
              showMeta={false}
              copyMessage
              codeBlock={codeBlock}
              reviewAction={reviewAction}
              session={session}
              onOpenImage={onOpenImage}
            />
          </div>
        )
      )}
      {completedFileChange && (
        <div className="activity-turn-file-handoff">
          <FileChangeCard
            item={completedFileChange}
            codeBlock={codeBlock}
            reviewAction={reviewAction}
            session={session}
          />
        </div>
      )}
      {finalSequence.length > 0 && (
        <div className="activity-turn-final">
          {finalSequence.map((item) => (
            <MemoizedActivityCard
              visible={visible}
              item={item}
              markdown={markdown}
              compact
              showMeta={false}
              copyMessage
              codeBlock={codeBlock}
              reviewAction={reviewAction}
              session={session}
              onOpenImage={onOpenImage}
              key={item.id}
            />
          ))}
        </div>
      )}
    </section>
  )
}

const MemoizedActivityTurn = memo(ActivityTurn)

export function ActivityTimeline({
  items,
  markdown = true,
  active = false,
  waitingFor,
  activeLabel,
  windowKey = 'default',
  codeBlock,
  hasEarlier = false,
  loadingEarlier = false,
  loadEarlier,
  reviewAction,
  session,
  overlays,
  visible = true,
}: {
  items: ActivityItem[]
  markdown?: boolean
  active?: boolean
  waitingFor?: TurnIntervention | undefined
  activeLabel?: ReactNode
  windowKey?: string
  codeBlock?: import('react').ComponentType<MarkdownCodeBlockProps> | undefined
  hasEarlier?: boolean
  loadingEarlier?: boolean
  loadEarlier?: (() => Promise<void>) | undefined
  reviewAction?: ComponentType<FileReviewActionProps> | undefined
  session?: ClientSessionService | undefined
  overlays?: ClientOverlays | undefined
  visible?: boolean
}): ReactNode {
  const [enlargedImages, setEnlargedImages] = useState<{
    images: readonly ChatImage[]
    index: number
    trigger: HTMLElement | null
  } | undefined>(undefined)
  const openImage = useCallback((images: readonly ChatImage[], index: number, trigger: HTMLElement) => {
    setEnlargedImages({ images, index, trigger })
  }, [])
  const closeImage = useCallback(() => setEnlargedImages(undefined), [])
  const setImageIndex = useCallback((index: number) => {
    setEnlargedImages((current) => current ? { ...current, index } : undefined)
  }, [])

  useEffect(() => {
    setEnlargedImages(undefined)
  }, [windowKey])

  useEffect(() => {
    if (!visible) setEnlargedImages(undefined)
  }, [visible])

  const previousTurns = useRef<{ key: string; turns: ActivityItem[][] } | undefined>(undefined)
  const turns = useMemo(() => {
    const prior = previousTurns.current?.key === windowKey
      ? previousTurns.current.turns
      : []
    const next = activityTurns(withAsyncQuestionAnswers(items), prior)
    previousTurns.current = { key: windowKey, turns: next }
    return next
  }, [items, windowKey])
  const [window, setWindow] = useState(() => ({
    key: windowKey,
    visibleTurns: INITIAL_VISIBLE_TURNS,
  }))
  const visibleTurns = window.key === windowKey
    ? window.visibleTurns
    : INITIAL_VISIBLE_TURNS
  const start = Math.max(0, turns.length - visibleTurns)
  const previousCompletedFiles = useRef<{
    key: string
    files: Map<string, ActivityItem[]>
  } | undefined>(undefined)
  const completedFiles = useMemo(() => {
    const previous = previousCompletedFiles.current?.key === windowKey
      ? previousCompletedFiles.current.files
      : undefined
    const filesByTurn = new Map<string, ActivityItem[]>()
    for (let index = start; index < turns.length; index++) {
      const id = turns[index]?.[0]?.id
      const files = completedLogicalTurnFiles(turns, index)
      if (id === undefined || files === undefined) continue
      const prior = previous?.get(id)
      // Streaming a later turn must not invalidate completed file summaries.
      filesByTurn.set(id, prior && sameActivityItems(prior, files) ? prior : files)
    }
    previousCompletedFiles.current = { key: windowKey, files: filesByTurn }
    return filesByTurn
  }, [turns, start, windowKey])

  const showEarlier = async (): Promise<void> => {
    if (start === 0 && hasEarlier && loadEarlier) await loadEarlier()
    setWindow((current) => ({
      key: windowKey,
      visibleTurns: Math.max(
        current.key === windowKey ? current.visibleTurns : INITIAL_VISIBLE_TURNS,
        visibleTurns + EARLIER_TURN_BATCH,
      ),
    }))
  }

  useEffect(() => {
    const reveal = (event: Event): void => {
      const detail = (event as CustomEvent<{ activityId?: unknown }>).detail
      if (typeof detail?.activityId !== 'string') return
      const turnIndex = turns.findIndex((turn) => (
        turn.some((item) => item.id === detail.activityId)
      ))
      if (turnIndex < 0) return
      setWindow((current) => ({
        key: windowKey,
        visibleTurns: Math.max(
          current.key === windowKey ? current.visibleTurns : INITIAL_VISIBLE_TURNS,
          turns.length - turnIndex,
        ),
      }))
    }
    document.addEventListener(ACTIVITY_REVEAL_EVENT, reveal)
    return () => document.removeEventListener(ACTIVITY_REVEAL_EVENT, reveal)
  }, [turns, windowKey])

  return (
    <>
      {(start > 0 || hasEarlier) && (
        <button
          className="activity-history-window"
          type="button"
          disabled={loadingEarlier}
          onClick={() => void showEarlier()}
        >
          {loadingEarlier ? 'Loading earlier activity…' : 'Show earlier activity'}
        </button>
      )}
      {turns.slice(start).map((turn, offset) => {
        const index = start + offset
        return (
          <MemoizedActivityTurn
            items={turn}
            markdown={markdown}
            active={active && index === turns.length - 1}
            activeLabel={active && index === turns.length - 1 ? activeLabel : undefined}
            waitingFor={active && index === turns.length - 1 ? waitingFor : undefined}
            latest={index === turns.length - 1}
            codeBlock={codeBlock}
            reviewAction={reviewAction}
            session={session}
            completedFileItems={completedFiles.get(turn[0]?.id ?? '')}
            onOpenImage={openImage}
            visible={visible}
            key={turn[0]?.id}
          />
        )
      })}
      {enlargedImages && (
        <ImageLightbox
          images={enlargedImages.images}
          index={enlargedImages.index}
          onIndexChange={setImageIndex}
          overlays={overlays}
          returnFocusTo={enlargedImages.trigger}
          onClose={closeImage}
        />
      )}
    </>
  )
}
