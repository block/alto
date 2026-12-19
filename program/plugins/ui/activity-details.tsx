import { Braces, Check, CircleAlert, Copy, Maximize2, Minimize2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isRecord } from '../../../src/shared/protocol.js'
import { pretty } from './values.js'

async function writeMessageToClipboard(content: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(content)
    return
  } catch {
    // Chromium can deny the async clipboard API in embedded or controlled
    // views. Keep the click useful by falling back to the legacy user-gesture
    // path, which does not require a separate permission grant.
  }

  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  const textarea = document.createElement('textarea')
  textarea.value = content
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.inset = '-10000px auto auto -10000px'
  document.body.append(textarea)
  try {
    textarea.select()
    if (!document.execCommand('copy')) throw new Error('Clipboard write was rejected')
  } finally {
    textarea.remove()
    active?.focus({ preventScroll: true })
  }
}

export function MessageCopyButton({
  content,
  subject,
}: {
  content: string
  subject: 'prompt' | 'reply' | 'output' | 'command' | 'details' | 'JSON'
}): ReactNode {
  const detail = subject !== 'prompt' && subject !== 'reply'
  const [feedback, setFeedback] = useState<'copied' | 'failed'>()
  const copied = feedback === 'copied'
  const label = copied ? `Copied ${subject}` : feedback === 'failed' ? 'Copy failed. Try again' : `Copy ${subject}`
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(undefined), 1_500)
    return () => window.clearTimeout(timer)
  }, [feedback])

  const copy = async (): Promise<void> => {
    try {
      await writeMessageToClipboard(content)
      setFeedback('copied')
    } catch {
      setFeedback('failed')
    }
  }

  return (
    <button
      className={`${detail ? 'icon-button compact' : 'activity-message-copy'}${copied ? ' is-copied' : ''}`}
      type="button"
      title={copied ? 'Copied' : label}
      aria-label={label}
      onClick={() => void copy()}
    >
      {copied ? <Check size={14} /> : feedback === 'failed' ? <CircleAlert size={14} /> : <Copy size={14} />}
    </button>
  )
}

type ToolField = [label: string, value: string]

function withTextResults(fields: ToolField[], parts: unknown): ToolField[] | undefined {
  if (parts == null) return fields
  if (!Array.isArray(parts)) return
  const results: string[] = []
  for (const part of parts) {
    if (!isRecord(part) || typeof part.text !== 'string') return
    results.push(part.text)
  }
  if (results.length) fields.push(['Result', results.join('\n')])
  return fields
}

// Decode only recognized envelopes, and only when their row is opened.
// Free-form tool results, partial JSON and large payloads stay literal.
function toolFields(text: string): ToolField[] | undefined {
  if (text.length > 128_000 || !text.startsWith('{')) return
  let item: unknown
  try { item = JSON.parse(text) } catch { return }
  if (!isRecord(item)) return
  if (item.type === 'subAgentActivity' && typeof item.agentPath === 'string') {
    const fields: ToolField[] = [['Agent', item.agentPath]]
    if (typeof item.kind === 'string') fields.push(['Activity', item.kind.charAt(0).toUpperCase() + item.kind.slice(1)])
    if (typeof item.model === 'string') fields.push(['Model', item.model])
    if (typeof item.reasoningEffort === 'string') fields.push(['Reasoning', item.reasoningEffort])
    return fields
  }
  if (item.type === 'mcpToolCall' && typeof item.server === 'string' && typeof item.tool === 'string') {
    const fields: ToolField[] = [['Server', item.server], ['Tool', item.tool]]
    if (isRecord(item.arguments) && Object.keys(item.arguments).length) fields.push(['Input', pretty(item.arguments)])
    if (isRecord(item.error) && typeof item.error.message === 'string') fields.push(['Error', item.error.message])
    if (item.result == null) return fields
    if (!isRecord(item.result) || !Array.isArray(item.result.content)) return
    if (!item.result.content.length && item.result.structuredContent != null) {
      fields.push(['Result', pretty(item.result.structuredContent)])
    }
    return withTextResults(fields, item.result.content)
  }
  if (item.type !== 'dynamicToolCall' || item.tool !== 'cordis' || !isRecord(item.arguments)) return
  const request = item.arguments
  const operation = request.operation === 'list' ? 'List tools'
    : request.operation === 'describe' ? 'Describe tool'
      : request.operation === 'invoke' ? 'Run tool' : undefined
  if (!operation) return
  const fields: ToolField[] = [['Action', operation]]
  if (typeof request.tool === 'string') fields.push(['Tool', request.tool])
  if (isRecord(request.arguments) && Object.keys(request.arguments).length) {
    fields.push(['Input', pretty(request.arguments)])
  }
  return withTextResults(fields, item.contentItems)
}

function DetailSection({ subject, text, tool = false }: {
  subject: 'command' | 'output' | 'details'
  text: string
  tool?: boolean
}): ReactNode {
  const viewport = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [full, setFull] = useState(false)
  const [raw, setRaw] = useState(false)
  const fields = useMemo(() => tool ? toolFields(text) : undefined, [tool, text])
  const preview = fields !== undefined && !raw
  const label = subject === 'command' ? 'Command' : subject === 'output' ? 'Output' : raw && fields ? 'JSON' : 'Details'
  const resizeLabel = full ? `Collapse ${subject}` : `Show full ${subject}`
  const formatLabel = raw ? 'Show summary' : 'Show raw JSON'
  const lineCount = useMemo(() => {
    if (preview || (!overflow && !full)) return 0
    let lines = text.endsWith('\n') ? 0 : 1
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++
    return lines
  }, [text, overflow, full, preview])

  useLayoutEffect(() => {
    const node = viewport.current
    if (!node || full) return
    // The text may grow after the viewport reaches its limit, or rewrap
    // when a split resizes. Only mounted, open details need observation.
    const observer = new ResizeObserver(() => setOverflow(node.scrollHeight > node.clientHeight))
    observer.observe(node)
    if (node.firstElementChild) observer.observe(node.firstElementChild)
    return () => observer.disconnect()
  }, [full, preview])

  return (
    <div className="activity-detail-section">
      <div className="activity-detail-toolbar">
        <span>{label}{lineCount > 1 && <span className="activity-detail-lines"> · {lineCount} lines</span>}</span>
        {fields && (
          <button
            className="activity-detail-format icon-button compact"
            type="button"
            title={formatLabel}
            aria-label={formatLabel}
            aria-pressed={raw}
            onClick={() => setRaw(!raw)}
          >
            <Braces size={14} />
          </button>
        )}
        {(overflow || full) && (
          <button
            className="icon-button compact"
            type="button"
            title={resizeLabel}
            aria-label={resizeLabel}
            aria-expanded={full}
            onClick={() => setFull(!full)}
          >
            {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        <MessageCopyButton subject={fields ? 'JSON' : subject} content={text} />
      </div>
      <div
        ref={viewport}
        className={`activity-detail-scroll${full ? ' is-full' : ''}`}
        role="region"
        aria-label={label}
        tabIndex={overflow && !full ? 0 : undefined}
      >
        {preview ? (
          <dl className="activity-detail-fields">
            {fields.map(([name, value]) => (
              <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        ) : <pre className="activity-content">{text}</pre>}
      </div>
    </div>
  )
}

export function ActivityDetails({ kind, content, command }: {
  kind: 'tool' | 'command'
  content: string
  command?: string | undefined
}): ReactNode {
  const hasContent = /\S/.test(content)
  if (!command && !hasContent) return null
  return (
    <div className="activity-details">
      {command && <DetailSection subject="command" text={command} />}
      {/* Older history and some providers combine the invocation and result. */}
      {hasContent && <DetailSection subject={command ? 'output' : 'details'} text={content} tool={kind === 'tool'} />}
    </div>
  )
}
