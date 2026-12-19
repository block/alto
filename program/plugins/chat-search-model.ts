import { toolActivityTitle, type ActivityItem } from './ui/activity-presentation.js'

export interface TextMatchOffset {
  start: number
  end: number
}

export interface ChatSearchDomMatch {
  activityId: string
  range: Range
}

export interface FoldedTurnMatch {
  anchorActivityId: string
  activityIds: string[]
  matchCount: number
}

export interface UnrenderedSearchResult {
  earliestUnwindowedActivityId?: string
  foldedTurns: FoldedTurnMatch[]
  foldedMatchCount: number
}

const IGNORED_MATCH_SELECTOR = [
  'button:not(.activity-tool-heading, .activity-tool-group-summary)',
  'svg',
  'script',
  'style',
  '[aria-hidden="true"]',
  '.activity-copy',
  '.activity-meta',
  '.activity-message-actions',
  '.activity-detail-toolbar',
  '.activity-response-meta',
  '.code-block-header',
  '.code-block-copy',
  '.mermaid-header',
  '.katex-mathml',
  '.file-change-actions',
  '.activity-history-window',
].join(', ')

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
])

const MAX_SEED_SELECTION_LENGTH = 120

export function stripMarkdownForSearch(source: string): string {
  return source
    .replace(/```[^\n]*\n?/g, '\n')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
}

function searchableContent(item: ActivityItem): string {
  // Tool output is literal text, including underscores, brackets and paths.
  if (item.kind === 'tool' || item.kind === 'command') {
    return item.command ? `${item.command}\n${item.content}` : item.content
  }
  return stripMarkdownForSearch(item.content)
}

export function searchableActivityText(item: ActivityItem, scope: 'all' | 'details' = 'all'): string {
  const parts: string[] = []
  if (item.content || item.command) parts.push(searchableContent(item))
  if (scope === 'all' && item.kind !== 'user' && item.kind !== 'agent' && item.title) {
    parts.push(item.kind === 'tool' || item.kind === 'command' ? toolActivityTitle(item.title) : item.title)
  }
  if (item.files?.length) {
    for (const file of item.files) {
      parts.push(file.path)
      if (file.diff) parts.push(file.diff)
    }
  }
  if (item.attachments?.length) {
    for (const attachment of item.attachments) {
      parts.push(attachment.name)
    }
  }
  if (item.questions?.length) {
    for (const question of item.questions) {
      if (question.title) parts.push(question.title)
      for (const option of question.options ?? []) {
        if (option) parts.push(option)
      }
    }
  }
  return parts.join('\n')
}

// For a yes/no check, avoid allocating an offset for every hit in long output.
export function hasTextMatch(text: string, query: string, caseSensitive: boolean): boolean {
  return Boolean(query) && (caseSensitive ? text.includes(query) : text.toLowerCase().includes(query.toLowerCase()))
}

// Only the visible DOM needs offsets. A folded command can contain
// thousands of matches, and is rescanned while the conversation streams.
function scanTextMatches(
  text: string,
  query: string,
  caseSensitive: boolean,
  offsets?: TextMatchOffset[],
): number {
  if (!query) return 0
  const haystack = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  let count = 0
  let index = 0
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index)
    if (found < 0) break
    offsets?.push({ start: found, end: found + needle.length })
    count++
    index = found + needle.length
  }
  return count
}

export function findTextOffsets(
  text: string,
  query: string,
  caseSensitive: boolean,
): TextMatchOffset[] {
  const offsets: TextMatchOffset[] = []
  scanTextMatches(text, query, caseSensitive, offsets)
  return offsets
}

export function countTextMatches(
  text: string,
  query: string,
  caseSensitive: boolean,
): number {
  return scanTextMatches(text, query, caseSensitive)
}

export function nextMatchIndex(
  current: number,
  total: number,
  delta: 1 | -1,
): number {
  if (total <= 0) return -1
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1
  return (current + delta + total) % total
}

export function clampMatchIndex(current: number, total: number): number {
  if (total <= 0) return -1
  if (current < 0) return 0
  return Math.min(current, total - 1)
}

function nearestBlock(node: Node, boundary: HTMLElement): HTMLElement {
  let current = node.parentElement
  while (current && current !== boundary) {
    if (BLOCK_TAGS.has(current.tagName)) return current
    current = current.parentElement
  }
  return boundary
}

interface TextSegment {
  node: Text
  start: number
  end: number
}

function findSegmentAt(
  segments: readonly TextSegment[],
  offset: number,
  preferEnd: boolean,
): { node: Text; offset: number } | undefined {
  for (const segment of segments) {
    if (preferEnd ? offset <= segment.end : offset < segment.end) {
      const local = Math.max(0, Math.min(segment.node.data.length, offset - segment.start))
      return { node: segment.node, offset: local }
    }
  }
  const last = segments.at(-1)
  if (!last) return undefined
  return { node: last.node, offset: last.node.data.length }
}

function flushTextGroup(
  doc: Document,
  activityId: string,
  nodes: readonly Text[],
  query: string,
  caseSensitive: boolean,
  matches: ChatSearchDomMatch[],
): void {
  if (!nodes.length) return
  const segments: TextSegment[] = []
  let combined = ''
  for (const node of nodes) {
    const data = node.data
    if (!data) continue
    const start = combined.length
    combined += data
    segments.push({ node, start, end: combined.length })
  }
  if (!combined) return
  const offsets = findTextOffsets(combined, query, caseSensitive)
  for (const offset of offsets) {
    const startPoint = findSegmentAt(segments, offset.start, false)
    const endPoint = findSegmentAt(segments, offset.end, true)
    if (!startPoint || !endPoint) continue
    try {
      const range = doc.createRange()
      range.setStart(startPoint.node, startPoint.offset)
      range.setEnd(endPoint.node, endPoint.offset)
      matches.push({ activityId, range })
    } catch {
      // Ignore detached or mutated text nodes during concurrent DOM updates.
    }
  }
}

export function findDomMatches(
  feed: HTMLElement,
  query: string,
  caseSensitive: boolean,
): ChatSearchDomMatch[] {
  if (!query) return []
  const doc = feed.ownerDocument
  const matches: ChatSearchDomMatch[] = []
  const articles = feed.querySelectorAll<HTMLElement>('[data-activity-id]')
  const filter = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4

  for (const article of articles) {
    const activityId = article.dataset.activityId
    if (!activityId) continue
    const walker = doc.createTreeWalker(article, filter)
    let currentBlock: HTMLElement | undefined
    let currentNodes: Text[] = []
    let node = walker.nextNode()
    while (node) {
      const textNode = node as Text
      const parent = textNode.parentElement
      if (textNode.data && parent && !parent.closest(IGNORED_MATCH_SELECTOR)) {
        const block = nearestBlock(textNode, article)
        if (currentBlock && block !== currentBlock) {
          flushTextGroup(doc, activityId, currentNodes, query, caseSensitive, matches)
          currentNodes = []
        }
        currentBlock = block
        currentNodes.push(textNode)
      }
      node = walker.nextNode()
    }
    flushTextGroup(doc, activityId, currentNodes, query, caseSensitive, matches)
  }

  return matches
}

function groupActivitiesByTurn(items: readonly ActivityItem[]): ActivityItem[][] {
  const turns: ActivityItem[][] = []
  for (const item of items) {
    if (turns.length === 0 || (item.kind === 'user' && !item.continuesTurn)) {
      turns.push([item])
    } else {
      turns[turns.length - 1]!.push(item)
    }
  }
  return turns
}

export function findUnrenderedMatches(
  activities: readonly ActivityItem[],
  renderedActivityIds: ReadonlySet<string>,
  query: string,
  caseSensitive: boolean,
  collapsedActivityIds: ReadonlySet<string> = new Set(),
): UnrenderedSearchResult {
  if (!query || !activities.length) {
    return { foldedTurns: [], foldedMatchCount: 0 }
  }
  const turns = groupActivitiesByTurn(activities)
  let firstRenderedTurn = turns.findIndex((turn) => (
    turn.some((item) => renderedActivityIds.has(item.id))
  ))
  if (firstRenderedTurn < 0) firstRenderedTurn = turns.length

  let earliestUnwindowedActivityId: string | undefined
  for (let index = 0; index < firstRenderedTurn; index += 1) {
    const turn = turns[index]!
    for (const item of turn) {
      if (item.kind !== 'user' && item.kind !== 'agent' && item.kind !== 'command' && item.kind !== 'tool') continue
      if (hasTextMatch(searchableActivityText(item), query, caseSensitive)) {
        earliestUnwindowedActivityId = item.id
        break
      }
    }
    if (earliestUnwindowedActivityId) break
  }

  const foldedTurns: FoldedTurnMatch[] = []
  let foldedMatchCount = 0
  for (let index = firstRenderedTurn; index < turns.length; index += 1) {
    const turn = turns[index]!
    const anchor = turn.find((item) => renderedActivityIds.has(item.id))
    if (!anchor) continue
    let turnMatches = 0
    const activityIds: string[] = []
    for (const item of turn) {
      const hidden = !renderedActivityIds.has(item.id) || collapsedActivityIds.has(item.id)
      if (!hidden) continue
      const text = searchableActivityText(item, collapsedActivityIds.has(item.id) ? 'details' : 'all')
      const count = countTextMatches(text, query, caseSensitive)
      if (count > 0) {
        turnMatches += count
        activityIds.push(item.id)
      }
    }
    if (turnMatches > 0) {
      foldedTurns.push({ anchorActivityId: anchor.id, activityIds, matchCount: turnMatches })
      foldedMatchCount += turnMatches
    }
  }

  return {
    ...(earliestUnwindowedActivityId ? { earliestUnwindowedActivityId } : {}),
    foldedTurns,
    foldedMatchCount,
  }
}

export function selectedSearchSeed(feed: HTMLElement | null): string | undefined {
  if (!feed || typeof window === 'undefined') return undefined
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  if (!feed.contains(range.commonAncestorContainer)) return undefined
  const text = selection.toString().trim()
  if (!text || text.length > MAX_SEED_SELECTION_LENGTH || /[\r\n]/.test(text)) return undefined
  return text
}

export function scrollTargetForMatch(
  feedRectTop: number,
  feedScrollTop: number,
  feedScrollHeight: number,
  feedClientHeight: number,
  matchRectTop: number,
  matchRectHeight: number,
): number {
  const matchTop = feedScrollTop + (matchRectTop - feedRectTop)
  const desiredOffset = Math.max(0, feedClientHeight * 0.36 - matchRectHeight / 2)
  const maximum = Math.max(0, feedScrollHeight - feedClientHeight)
  return Math.min(maximum, Math.max(0, matchTop - desiredOffset))
}
