import {
  Children,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TableHTMLAttributes,
  type ThHTMLAttributes,
} from 'react'
import {
  FileText,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  ListChecks,
  Upload,
} from 'lucide-react'
import { SiGithub, SiLinear } from 'react-icons/si'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkDirective from 'remark-directive'
import remarkGfm from 'remark-gfm'
import type {
  MarkdownCodeBlockProps,
  MarkdownFileLinkHandler,
  MarkdownLinkHandler,
  MarkdownMathRenderer,
} from '../markdown-api.js'
import {
  markdownLinkScheme,
  markdownLinkSchemes,
  openMarkdownFileLink,
  openMarkdownLink,
  resolveMarkdownFileLink,
  resolveMarkdownLink,
} from '../markdown-api.js'
import { MarkdownLink } from '../markdown-link.js'
import { WorkingShimmer, WorkingShimmerContext } from './working-shimmer.js'

interface DirectiveNode {
  type: string
  name?: string
  attributes?: Record<string, string | null | undefined>
  children?: DirectiveNode[]
  data?: {
    hName?: string
    hProperties?: Record<string, string>
  }
}

const gitActions = new Set([
  'git-stage',
  'git-commit',
  'git-push',
  'git-create-branch',
  'git-create-pr',
])

function directiveHref(
  protocol: 'codex-file-citation' | 'codex-git-action',
  name: string,
  attributes: DirectiveNode['attributes'],
): string {
  const params = new URLSearchParams({ name })
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (typeof value === 'string') params.set(key, value)
  }
  return `${protocol}:?${params}`
}

function codexDirectives() {
  return (tree: DirectiveNode): void => {
    const visit = (node: DirectiveNode): void => {
      const directive = node.type === 'textDirective' || node.type === 'leafDirective'
      if (directive && node.name === 'codex-file-citation') {
        node.data = {
          hName: 'a',
          hProperties: {
            href: directiveHref('codex-file-citation', node.name, node.attributes),
          },
        }
      } else if (directive && node.name && gitActions.has(node.name)) {
        node.data = {
          hName: 'a',
          hProperties: {
            href: directiveHref('codex-git-action', node.name, node.attributes),
          },
        }
      }
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}

const markdownPlugins = [remarkGfm, remarkDirective, codexDirectives]

function localFileUrl(value: string): URL | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'file:'
    || url.username !== ''
    || url.password !== ''
    || (url.hostname !== '' && url.hostname !== 'localhost')
  ) return undefined
  const path = decodedUriComponent(url.pathname)
  if (!path || path.includes('\0')) return undefined
  return url
}

const SKIP_AUTOLINK_NODES = new Set([
  'link',
  'linkReference',
  'definition',
  'code',
  'inlineCode',
  'html',
])

interface AutolinkMdastNode {
  type: string
  value?: string
  url?: string
  children?: AutolinkMdastNode[]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function trimAutolinkTrailing(raw: string): string {
  let end = raw.length
  while (end > 0) {
    const ch = raw[end - 1]!
    if (
      ch === '.'
      || ch === ','
      || ch === ':'
      || ch === ';'
      || ch === '!'
      || ch === '?'
      || ch === '\''
      || ch === '"'
    ) {
      end -= 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{'
      let balance = 0
      for (let i = 0; i < end; i++) {
        if (raw[i] === open) balance += 1
        else if (raw[i] === ch) balance -= 1
      }
      if (balance < 0) {
        end -= 1
        continue
      }
    }
    break
  }
  return raw.slice(0, end)
}

function createCustomSchemeAutolinkPlugin(
  links: readonly MarkdownLinkHandler[],
  urlTransform?: (url: string, key: string) => string,
): (() => (tree: AutolinkMdastNode) => void) | undefined {
  const schemes = markdownLinkSchemes(links).filter(
    (scheme) => scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto',
  )
  if (!schemes.length) return undefined
  const pattern = new RegExp(`(?:${schemes.map(escapeRegExp).join('|')}):\\/\\/[^\\s<>"]+`, 'giu')
  return () => (tree: AutolinkMdastNode): void => {
    const visit = (node: AutolinkMdastNode): void => {
      if (SKIP_AUTOLINK_NODES.has(node.type) || !Array.isArray(node.children)) return
      const nextChildren: AutolinkMdastNode[] = []
      let mutated = false
      for (const child of node.children) {
        if (child.type !== 'text' || typeof child.value !== 'string' || !child.value.includes('://')) {
          visit(child)
          nextChildren.push(child)
          continue
        }
        const value = child.value
        pattern.lastIndex = 0
        let lastIndex = 0
        let matched = false
        for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
          const start = match.index
          if (start > 0 && /[A-Za-z0-9_+.-]/u.test(value[start - 1]!)) continue
          const candidate = trimAutolinkTrailing(match[0])
          if (!candidate || !resolveMarkdownLink(links, candidate)) continue
          if (urlTransform && !urlTransform(candidate, 'href')) continue
          if (start > lastIndex) {
            nextChildren.push({ type: 'text', value: value.slice(lastIndex, start) })
          }
          nextChildren.push({
            type: 'link',
            url: candidate,
            children: [{ type: 'text', value: candidate }],
          })
          lastIndex = start + candidate.length
          matched = true
        }
        if (matched) {
          if (lastIndex < value.length) {
            nextChildren.push({ type: 'text', value: value.slice(lastIndex) })
          }
          mutated = true
        } else {
          nextChildren.push(child)
        }
      }
      if (mutated) node.children = nextChildren
    }
    visit(tree)
  }
}

function markdownUrlTransform(
  url: string,
  key?: string,
  links: readonly MarkdownLinkHandler[] = [],
): string {
  if (url.startsWith('codex-file-citation:') || url.startsWith('codex-git-action:')) return url
  if (key === 'href' && localFileUrl(url)) return url
  if (key === 'href' && markdownLinkScheme(url) && resolveMarkdownLink(links, url)) return url
  return defaultUrlTransform(url)
}

const MathRendererContext = createContext<MarkdownMathRenderer | undefined>(undefined)
const FileLinkHandlersContext = createContext<readonly MarkdownFileLinkHandler[]>([])
const LinkHandlersContext = createContext<readonly MarkdownLinkHandler[]>([])

const minimumMarkdownColumnWidth = 72

interface MarkdownTableResizeController {
  begin: (handle: HTMLSpanElement, event: ReactPointerEvent<HTMLSpanElement>) => void
  nudge: (handle: HTMLSpanElement, delta: number) => void
  reset: () => void
}

interface MarkdownColumnDrag {
  column: number
  pointerId: number
  startX: number
  widths: readonly number[]
  handle: HTMLSpanElement
}

const MarkdownTableResizeContext = createContext<MarkdownTableResizeController | undefined>(undefined)

function columnIndex(handle: HTMLSpanElement): number | undefined {
  const header = handle.closest('th')
  return header instanceof HTMLTableCellElement ? header.cellIndex : undefined
}

function measuredColumnWidths(table: HTMLTableElement | null): number[] {
  const row = table?.tHead?.rows.item(0) ?? table?.rows.item(0)
  return row ? Array.from(row.cells, (cell) => cell.getBoundingClientRect().width) : []
}

function resizedColumns(
  widths: readonly number[],
  column: number,
  delta: number,
): number[] {
  const nextColumn = column + 1
  const current = widths[column]
  const adjacent = widths[nextColumn]
  if (current === undefined || adjacent === undefined) return [...widths]
  const clamped = Math.max(
    minimumMarkdownColumnWidth - current,
    Math.min(delta, adjacent - minimumMarkdownColumnWidth),
  )
  return widths.map((width, index) => (
    index === column ? current + clamped : index === nextColumn ? adjacent - clamped : width
  ))
}

function ResizableMarkdownTable({
  children,
  className,
  node: _node,
  style,
  ...props
}: TableHTMLAttributes<HTMLTableElement> & { node?: unknown }): ReactNode {
  const tableRef = useRef<HTMLTableElement>(null)
  const widthsRef = useRef<readonly number[] | undefined>(undefined)
  const dragRef = useRef<MarkdownColumnDrag | undefined>(undefined)
  const [widths, setWidths] = useState<readonly number[] | undefined>(undefined)
  const [resizing, setResizing] = useState(false)

  const updateWidths = useCallback((next: readonly number[] | undefined): void => {
    widthsRef.current = next
    setWidths(next)
  }, [])

  const begin = useCallback((
    handle: HTMLSpanElement,
    event: ReactPointerEvent<HTMLSpanElement>,
  ): void => {
    const column = columnIndex(handle)
    const measured = measuredColumnWidths(tableRef.current)
    if (column === undefined || column >= measured.length - 1) return
    event.preventDefault()
    handle.setPointerCapture(event.pointerId)
    dragRef.current = {
      column,
      pointerId: event.pointerId,
      startX: event.clientX,
      widths: measured,
      handle,
    }
    updateWidths(measured)
    setResizing(true)
  }, [updateWidths])

  const finishDrag = useCallback((pointerId?: number): void => {
    const drag = dragRef.current
    if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return
    dragRef.current = undefined
    setResizing(false)
    if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId)
  }, [])

  useEffect(() => {
    const move = (event: PointerEvent): void => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      if (event.buttons === 0) {
        finishDrag(event.pointerId)
        return
      }
      event.preventDefault()
      updateWidths(resizedColumns(drag.widths, drag.column, event.clientX - drag.startX))
    }
    const end = (event: PointerEvent): void => finishDrag(event.pointerId)
    const blur = (): void => finishDrag()
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('blur', blur)
    }
  }, [finishDrag, updateWidths])

  const nudge = useCallback((handle: HTMLSpanElement, delta: number): void => {
    const column = columnIndex(handle)
    const current = widthsRef.current ?? measuredColumnWidths(tableRef.current)
    if (column === undefined || column >= current.length - 1) return
    updateWidths(resizedColumns(current, column, delta))
  }, [updateWidths])

  const reset = useCallback((): void => {
    finishDrag()
    updateWidths(undefined)
  }, [finishDrag, updateWidths])
  const controller = useMemo<MarkdownTableResizeController>(() => ({
    begin,
    nudge,
    reset,
  }), [begin, nudge, reset])
  const tableWidth = widths?.reduce((total, width) => total + width, 0)

  return (
    <div className="markdown-table-shell">
      <MarkdownTableResizeContext value={controller}>
        <table
          {...props}
          ref={tableRef}
          className={[
            className,
            widths ? 'markdown-table-resized' : '',
            resizing ? 'markdown-table-resizing' : '',
          ].filter(Boolean).join(' ')}
          style={{
            ...style,
            ...(tableWidth ? { tableLayout: 'fixed', width: `${tableWidth}px` } : {}),
          }}
        >
          {widths && (
            <colgroup>
              {widths.map((width, index) => <col key={index} style={{ width: `${width}px` }} />)}
            </colgroup>
          )}
          {children}
        </table>
      </MarkdownTableResizeContext>
    </div>
  )
}

function ResizableMarkdownHeader({
  children,
  node: _node,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & { node?: unknown }): ReactNode {
  const resize = useContext(MarkdownTableResizeContext)
  const onKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>): void => {
    if (!resize) return
    const step = event.shiftKey ? 32 : 12
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      resize.nudge(event.currentTarget, event.key === 'ArrowLeft' ? -step : step)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      resize.reset()
    }
  }
  return (
    <th {...props}>
      <span className="markdown-table-heading">{children}</span>
      {resize && (
        <span
          className="markdown-table-resize-handle"
          role="separator"
          aria-label="Resize table column"
          aria-orientation="vertical"
          tabIndex={0}
          title="Drag to resize · double-click to reset"
          onDoubleClick={resize.reset}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => resize.begin(event.currentTarget, event)}
        />
      )}
    </th>
  )
}

const markdownBlockTags = new Set([
  'blockquote',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ol',
  'p',
  'pre',
  'table',
  'ul',
])

function markdownTagName(node: ReactNode): string | undefined {
  if (!isValidElement<{ node?: { tagName?: string } }>(node)) return undefined
  if (typeof node.type === 'string') return node.type
  return node.props.node?.tagName
}

interface ShimmerMdastNode {
  type: string
  value?: string
  children?: ShimmerMdastNode[]
  data?: {
    hProperties?: Record<string, unknown>
    [key: string]: unknown
  }
}

function isHeaderMdastParagraph(node: ShimmerMdastNode): boolean {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) return false
  let start = 0
  while (start < node.children.length) {
    const child = node.children[start]
    if (!child || child.type !== 'text' || (child.value ?? '').trim()) break
    start += 1
  }
  const first = node.children[start]
  if (!first || first.type !== 'strong') return false
  const rest = node.children.slice(start + 1)
  const restHasContent = rest.some((child) => child.type !== 'text' || Boolean((child.value ?? '').trim()))
  if (!restHasContent) return true
  const next = rest[0]
  return Boolean(next && (next.type === 'break' || (next.type === 'text' && /^[ \t]*\r?\n/.test(next.value ?? ''))))
}

function setShimmerTarget(node: ShimmerMdastNode, target: 'header' | 'none'): void {
  node.data = {
    ...node.data,
    hProperties: {
      ...node.data?.hProperties,
      'data-shimmer-target': target,
    },
  }
}

function markDescendantsNoShimmer(node: ShimmerMdastNode, skip: ShimmerMdastNode): void {
  if (node === skip) return
  if (node.type === 'heading' || node.type === 'paragraph' || node.type === 'listItem') {
    setShimmerTarget(node, 'none')
  }
  if (!Array.isArray(node.children)) return
  for (const child of node.children) markDescendantsNoShimmer(child, skip)
}

function remarkLatestShimmerHeader() {
  return (tree: ShimmerMdastNode): void => {
    const children = tree.children ?? []
    let latestHeader: ShimmerMdastNode | undefined
    for (const child of children) {
      if (child.type === 'heading' || isHeaderMdastParagraph(child)) {
        latestHeader = child
      }
    }
    if (!latestHeader) return
    setShimmerTarget(latestHeader, 'header')
    for (const child of children) {
      markDescendantsNoShimmer(child, latestHeader)
    }
  }
}

function isStrongNode(node: ReactNode): boolean {
  return markdownTagName(node) === 'strong'
}

function isLineBreakNode(node: ReactNode): boolean {
  return markdownTagName(node) === 'br'
}

function splitBoldHeader(children: ReactNode): { header: ReactNode; rest: ReactNode[] } | undefined {
  const nodes = Children.toArray(children)
  let start = 0
  while (start < nodes.length) {
    const current = nodes[start]
    if (typeof current !== 'string' || current.trim()) break
    start += 1
  }
  if (start >= nodes.length || !isStrongNode(nodes[start])) return undefined

  const remaining = nodes.slice(start + 1)
  const restHasContent = remaining.some((node) => typeof node !== 'string' || node.trim().length > 0)
  if (!restHasContent) return { header: children, rest: [] }

  const next = remaining[0]
  if (isLineBreakNode(next) || (typeof next === 'string' && /^[ \t]*\r?\n/.test(next))) {
    return { header: nodes.slice(0, start + 1), rest: remaining }
  }
  return undefined
}

function lineFragmentChildren(children: ReactNode, active?: boolean): ReactNode {
  const result: ReactNode[] = []
  let inline: ReactNode[] = []
  let segment = 0
  const flush = (): void => {
    if (!inline.length) return
    result.push(
      <WorkingShimmer className="activity-text-line" {...(active !== undefined ? { active } : {})} key={`line:${segment}`}>
        {inline}
      </WorkingShimmer>,
    )
    inline = []
    segment += 1
  }
  for (const child of Children.toArray(children)) {
    const tag = markdownTagName(child)
    if (tag && markdownBlockTags.has(tag)) {
      flush()
      result.push(child)
    } else {
      inline.push(child)
    }
  }
  flush()
  return result
}

export function MarkdownMathProvider({
  renderer,
  fileLinks = [],
  links = [],
  children,
}: {
  renderer: MarkdownMathRenderer | undefined
  fileLinks?: readonly MarkdownFileLinkHandler[]
  links?: readonly MarkdownLinkHandler[]
  children: ReactNode
}): ReactNode {
  return (
    <MathRendererContext value={renderer}>
      <FileLinkHandlersContext value={fileLinks}>
        <LinkHandlersContext value={links}>{children}</LinkHandlersContext>
      </FileLinkHandlersContext>
    </MathRendererContext>
  )
}

type GitActionName =
  | 'git-stage'
  | 'git-commit'
  | 'git-push'
  | 'git-create-branch'
  | 'git-create-pr'

export type SmartLinkDetails =
  | { kind: 'github' | 'linear'; label?: string }
  | {
    kind: 'file'
    label: string
    path: string
    purpose?: string
    line?: number
    endLine?: number
    column?: number
  }
  | {
    kind: 'git'
    action: GitActionName
    label: string
    cwd?: string
    url?: string
  }

function basename(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/$/, '').split('/').at(-1) || path
}

function positiveInteger(value: string | null | undefined): number | undefined {
  if (!value || !/^\d+$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function localFileDetails(
  rawPath: string,
  explicitLine?: string,
  explicitEndLine?: string,
  explicitColumn?: string,
): Extract<SmartLinkDetails, { kind: 'file' }> {
  const fragmentLocation = /^(.*)#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/.exec(rawPath)
  const suffixLocation = fragmentLocation ? undefined : /^(.*):(\d+)(?::(\d+))?$/.exec(rawPath)
  const path = fragmentLocation?.[1] ?? suffixLocation?.[1] ?? rawPath
  const line = positiveInteger(explicitLine ?? fragmentLocation?.[2] ?? suffixLocation?.[2])
  const endLine = positiveInteger(explicitEndLine ?? fragmentLocation?.[4])
  const column = positiveInteger(explicitColumn ?? fragmentLocation?.[3] ?? suffixLocation?.[3])
  const location = line
    ? column
      ? `:${line}:${column}`
      : endLine && endLine > line
        ? `:${line}-${endLine}`
        : `:${line}`
    : ''
  return {
    kind: 'file',
    label: `${basename(path)}${location}`,
    path,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(column ? { column } : {}),
  }
}

function decodedUriComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

function gitActionDetails(url: URL): SmartLinkDetails | undefined {
  const action = url.searchParams.get('name')
  if (!action || !gitActions.has(action)) return undefined
  const branch = url.searchParams.get('branch') ?? undefined
  const target = url.searchParams.get('url') ?? undefined
  const draft = url.searchParams.get('isDraft') === 'true'
  const pull = target ? /\/pull\/(\d+)(?:\/|$)/.exec(target)?.[1] : undefined
  const label = action === 'git-stage'
    ? 'Staged changes'
    : action === 'git-commit'
      ? 'Committed'
      : action === 'git-push'
        ? branch ? `Pushed ${branch}` : 'Pushed'
        : action === 'git-create-branch'
          ? branch ? `Created ${branch}` : 'Created branch'
          : `${draft ? 'Opened draft' : 'Opened'} ${pull ? `#${pull}` : 'PR'}`
  return {
    kind: 'git',
    action: action as GitActionName,
    label,
    ...(url.searchParams.get('cwd') ? { cwd: url.searchParams.get('cwd')! } : {}),
    ...(target ? { url: target } : {}),
  }
}

export function smartLinkDetails(href: string, text?: string): SmartLinkDetails | undefined {
  const localPath = href.startsWith('/')
    ? decodedUriComponent(href)
    : /^[A-Za-z]:[\\/]/.test(href)
      ? href
      : undefined
  if (localPath) {
    return localFileDetails(localPath)
  }

  let url: URL
  try {
    url = new URL(href)
  } catch {
    return undefined
  }

  if (url.protocol === 'codex-file-citation:') {
    const path = url.searchParams.get('path')
    if (!path) return undefined
    const purpose = url.searchParams.get('purpose') ?? undefined
    const line = url.searchParams.get('line')
      ?? url.searchParams.get('startLine')
      ?? url.searchParams.get('lineNumber')
    const endLine = url.searchParams.get('endLine')
    const column = url.searchParams.get('column')
      ?? url.searchParams.get('startColumn')
    return {
      ...localFileDetails(path, line ?? undefined, endLine ?? undefined, column ?? undefined),
      ...(purpose ? { purpose } : {}),
    }
  }

  if (url.protocol === 'file:') {
    if (!localFileUrl(href)) return undefined
    const path = decodedUriComponent(url.pathname)
    if (!path) return undefined
    const normalized = /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path
    const locationHash = /^#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.test(url.hash) ? url.hash : ''
    return localFileDetails(`${normalized}${locationHash}`)
  }

  if (url.protocol === 'codex-git-action:') return gitActionDetails(url)

  const visibleText = text?.trim()
  if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
    const issue = /\/(?:pull|issues)\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1]
    const commit = /\/commit\/([a-f\d]{7,40})(?:\/|$)/i.exec(url.pathname)?.[1]
    const compact = !visibleText || visibleText === href || visibleText === url.toString()
    return {
      kind: 'github',
      ...(compact && issue ? { label: `#${issue}` } : {}),
      ...(compact && !issue && commit ? { label: commit.slice(0, 7) } : {}),
    }
  }

  if (url.hostname === 'linear.app' || url.hostname.endsWith('.linear.app')) {
    const issue = /\/issue\/([A-Za-z][A-Za-z\d]*-\d+)(?:\/|$)/.exec(url.pathname)?.[1]
    const compact = !visibleText || visibleText === href || visibleText === url.toString()
    return {
      kind: 'linear',
      ...(compact && issue ? { label: issue.toUpperCase() } : {}),
    }
  }

  return undefined
}

function localFileHref(path: string): string {
  const url = new URL('file:///')
  url.pathname = /^[A-Za-z]:[\\/]/.test(path) ? `/${path.replaceAll('\\', '/')}` : path
  return url.toString()
}

function GitActionIcon({ action }: { action: GitActionName }): ReactNode {
  if (action === 'git-stage') return <ListChecks size={13} aria-hidden="true" />
  if (action === 'git-commit') return <GitCommitHorizontal size={13} aria-hidden="true" />
  if (action === 'git-push') return <Upload size={13} aria-hidden="true" />
  if (action === 'git-create-branch') return <GitBranch size={13} aria-hidden="true" />
  return <GitPullRequest size={13} aria-hidden="true" />
}

function plainText(children: ReactNode): string | undefined {
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  if (!Array.isArray(children)) return undefined
  const parts = children.map(plainText)
  return parts.every((part) => part !== undefined) ? parts.join('') : undefined
}

function hasInlineCode(children: ReactNode): boolean {
  return Children.toArray(children).some((child) => markdownTagName(child) === 'code')
}

function siteLinkPreview(href: string | undefined): string | undefined {
  if (!href) return undefined
  try {
    const url = new URL(href)
    return url.protocol === 'http:' || url.protocol === 'https:' ? href : undefined
  } catch {
    return undefined
  }
}

function fencedCode(children: ReactNode): MarkdownCodeBlockProps | undefined {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) return undefined
  const code = plainText(children.props.children)
  if (code === undefined) return undefined
  const language = /(?:^|\s)language-([^\s]+)/.exec(children.props.className ?? '')?.[1]
  const normalized = code.endsWith('\n') ? code.slice(0, -1) : code
  return {
    code: normalized,
    ...(language ? { language } : {}),
  }
}

function displayMath(children: ReactNode): string | undefined {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) return undefined
  const classes = new Set((children.props.className ?? '').split(/\s+/))
  if (!classes.has('language-math') || !classes.has('math-display')) return undefined
  const formula = plainText(children.props.children)
  return formula?.endsWith('\n') ? formula.slice(0, -1) : formula
}

function SmartLink({
  href,
  children,
  className,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement>): ReactNode {
  const fileLinks = useContext(FileLinkHandlersContext)
  const links = useContext(LinkHandlersContext)
  if (!href) return <span className={className}>{children}</span>
  const text = plainText(children)
  const details = smartLinkDetails(href, text)

  if (details?.kind === 'file') {
    const handler = resolveMarkdownFileLink(fileLinks, details.path)
    const desktopOpenFile = typeof window === 'undefined'
      ? undefined
      : window.__ALTO_DESKTOP__?.openFile
    return (
      <a
        {...props}
        href={localFileHref(details.path)}
        className={['file-citation', className].filter(Boolean).join(' ')}
        data-file-link-handler={handler?.id}
        title={details.path}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => {
          props.onClick?.(event)
          if (event.defaultPrevented || event.button !== 0
            || event.metaKey
            || event.ctrlKey
            || event.shiftKey
            || event.altKey
          ) return
          if (!handler && !desktopOpenFile) return
          if (openMarkdownFileLink(fileLinks, details, event.currentTarget)) {
            event.preventDefault()
            return
          }
          if (desktopOpenFile) {
            event.preventDefault()
            void desktopOpenFile(details.path).catch((error: unknown) => {
              console.error(`Could not open local file ${details.path}`, error)
            })
          }
        }}
      >
        <FileText size={12} strokeWidth={1.6} aria-hidden="true" />
        <span>{details.label}</span>
      </a>
    )
  }

  if (details?.kind === 'git') {
    const content = (
      <>
        <GitActionIcon action={details.action} />
        <span>{details.label}</span>
      </>
    )
    const gitClass = ['git-action', details.url ? 'git-action-link' : '', className]
      .filter(Boolean)
      .join(' ')
    return details.url ? (
      <MarkdownLink
        href={details.url}
        className={gitClass}
        preview={siteLinkPreview(details.url)}
        target="_blank"
        rel="noreferrer"
      >
        {content}
      </MarkdownLink>
    ) : (
      <span className={gitClass} title={details.cwd}>{content}</span>
    )
  }

  const linkHandler = href ? resolveMarkdownLink(links, href) : undefined
  if (linkHandler && href) {
    const inlineCode = hasInlineCode(children)
    const presentation = linkHandler.present?.({
      href,
      ...(text !== undefined ? { text } : {}),
      children,
      ...(className ? { className } : {}),
      hasInlineCode: inlineCode,
    })
    const preview = presentation?.preview === false
      ? undefined
      : presentation?.preview ?? href
    const externalHttp = Boolean(siteLinkPreview(href))
    return (
      <MarkdownLink
        {...props}
        href={href}
        preview={preview}
        title={presentation?.title ?? props.title}
        data-link-handler={linkHandler.id}
        className={[
          'smart-link',
          inlineCode ? 'smart-link-code' : '',
          presentation?.className,
          className,
        ].filter(Boolean).join(' ')}
        {...(externalHttp ? { target: '_blank', rel: 'noreferrer' } : {})}
        onClick={(event) => {
          props.onClick?.(event)
          if (
            event.defaultPrevented
            || event.button !== 0
            || event.metaKey
            || event.ctrlKey
            || event.shiftKey
            || event.altKey
          ) return
          if (openMarkdownLink(links, { href, ...(text !== undefined ? { text } : {}) }, event.currentTarget)) {
            event.preventDefault()
          }
        }}
      >
        {presentation?.icon}
        <span>{presentation?.label ?? children}</span>
      </MarkdownLink>
    )
  }

  if (!details) {
    return (
      <MarkdownLink
        {...props}
        href={href}
        className={className}
        preview={siteLinkPreview(href)}
        target="_blank"
        rel="noreferrer"
      >
        {children}
      </MarkdownLink>
    )
  }

  return (
    <MarkdownLink
      {...props}
      href={href}
      preview={siteLinkPreview(href)}
      className={[
        'smart-link',
        `smart-link-${details.kind}`,
        hasInlineCode(children) ? 'smart-link-code' : '',
        className,
      ].filter(Boolean).join(' ')}
      target="_blank"
      rel="noreferrer"
    >
      {details.kind === 'github'
        ? <SiGithub className="smart-link-icon" size={14} aria-hidden="true" />
        : <SiLinear className="smart-link-icon smart-link-linear-icon" size={14} aria-hidden="true" />}
      <span>{details.label ?? children}</span>
    </MarkdownLink>
  )
}

export function MarkdownContent({
  source,
  className,
  label,
  codeBlock: CodeBlock,
  urlTransform,
}: {
  source: string
  className: string
  label?: string
  codeBlock?: ComponentType<MarkdownCodeBlockProps>
  urlTransform?: (url: string, key: string) => string
}): ReactNode {
  const math = useContext(MathRendererContext)
  const links = useContext(LinkHandlersContext)
  const shimmerMode = useContext(WorkingShimmerContext)
  const shimmerLatestHeader = shimmerMode === 'latest-header'
  const shimmerAll = shimmerMode === true || shimmerMode === 'all'
  const Math = math?.component
  const markdownSource = math?.preprocess ? math.preprocess(source) : source
  const customAutolinkPlugin = useMemo(
    () => createCustomSchemeAutolinkPlugin(links, urlTransform),
    [links, urlTransform],
  )
  const remarkPlugins = useMemo(
    () => [
      ...markdownPlugins,
      ...(customAutolinkPlugin ? [customAutolinkPlugin] : []),
      ...(shimmerLatestHeader ? [remarkLatestShimmerHeader] : []),
      ...(math ? math.remarkPlugins : []),
    ],
    [customAutolinkPlugin, math, shimmerLatestHeader],
  )
  const components = useMemo<Components>(() => {
    const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'): NonNullable<Components['h1']> => (
      ({ node: _node, children, ...rawProps }) => {
        const { ['data-shimmer-target']: target, ...props } = rawProps as typeof rawProps & { 'data-shimmer-target'?: string }
        const active = shimmerLatestHeader ? target === 'header' : shimmerAll
        return (
          <Tag {...props}>
            {active
              ? <WorkingShimmer className="activity-text-line" active>{children}</WorkingShimmer>
              : children}
          </Tag>
        )
      }
    )
    return {
      a: ({ node: _node, ...props }) => <SmartLink {...props} />,
      table: ResizableMarkdownTable,
      th: ResizableMarkdownHeader,
      h1: heading('h1'),
      h2: heading('h2'),
      h3: heading('h3'),
      h4: heading('h4'),
      h5: heading('h5'),
      h6: heading('h6'),
      p: ({ node: _node, children, ...rawProps }) => {
        const { ['data-shimmer-target']: target, ...props } = rawProps as typeof rawProps & { 'data-shimmer-target'?: string }
        if (!shimmerLatestHeader) {
          return <p {...props}><WorkingShimmer className="activity-text-line">{children}</WorkingShimmer></p>
        }
        if (target === 'none') {
          return <p {...props}><WorkingShimmer className="activity-text-line" active={false}>{children}</WorkingShimmer></p>
        }
        if (target === 'header') {
          const split = splitBoldHeader(children)
          if (split) {
            return (
              <p {...props}>
                <WorkingShimmer className="activity-text-line" active>{split.header}</WorkingShimmer>
                {split.rest}
              </p>
            )
          }
        }
        return <p {...props}><WorkingShimmer className="activity-text-line" active>{children}</WorkingShimmer></p>
      },
      li: ({ node: _node, children, ...rawProps }) => {
        const { ['data-shimmer-target']: target, ...props } = rawProps as typeof rawProps & { 'data-shimmer-target'?: string }
        const active = shimmerLatestHeader ? target !== 'none' : undefined
        return <li {...props}>{lineFragmentChildren(children, active)}</li>
      },
      pre: ({ node: _node, children, ...props }) => {
        const formula = displayMath(children)
        if (Math && formula !== undefined) return <Math formula={formula} display />
        const block = fencedCode(children)
        return CodeBlock && block
          ? <CodeBlock {...block} />
          : <pre {...props}>{children}</pre>
      },
      code: ({ node: _node, className, children, ...props }) => {
        const classes = new Set((className ?? '').split(/\s+/))
        const formula = plainText(children)
        return Math && formula !== undefined && classes.has('language-math') && classes.has('math-inline')
          ? <Math formula={formula} display={false} />
          : <code {...props} className={className}>{children}</code>
      },
    }
  }, [CodeBlock, Math, shimmerAll, shimmerLatestHeader])
  return (
    <div className={className} aria-label={label}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        skipHtml
        urlTransform={(url, key) => markdownUrlTransform(urlTransform ? urlTransform(url, key) : url, key, links)}
        components={components}
      >
        {markdownSource}
      </ReactMarkdown>
    </div>
  )
}

export function MessageMarkdown({
  source,
  codeBlock,
}: {
  source: string
  codeBlock?: ComponentType<MarkdownCodeBlockProps>
}): ReactNode {
  return (
    <MarkdownContent
      source={source}
      className="activity-content activity-markdown"
      {...(codeBlock ? { codeBlock } : {})}
    />
  )
}
