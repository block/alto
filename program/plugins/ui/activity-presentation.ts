import type { RpcNotification } from '../../../src/shared/protocol.js'
import { activityFrom as transcriptActivityFrom, type ActivityItem as TranscriptItem } from './activity-model.js'
import { recordAt } from './values.js'

// A command is presentation metadata. The shared transcript also carries
// preformatted provider output, which must never be split by guessing at
// delimiters in the text.
export interface ActivityItem extends TranscriptItem {
  command?: string
}

export function activityFrom(notification: RpcNotification): ActivityItem | undefined {
  const activity = transcriptActivityFrom(notification)
  if (activity?.kind !== 'command') return activity
  const item = recordAt(notification.params, 'item')
  if (item?.type !== 'commandExecution') return activity
  const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : item.text
  return {
    ...activity,
    ...(typeof item.command === 'string' ? { command: item.command } : {}),
    // Output deltas append to content. Never append the first line of
    // stdout directly to the invocation or lose the command on completion.
    content: typeof output === 'string' ? output : '',
    ...(typeof output !== 'string' && notification.method === 'item/completed'
      ? { contentUpdate: 'append' as const }
      : {}),
  }
}

// Live and saved transcripts can both contain the provider's internal tool
// name. Normalize display text here without rewriting the stored activity.
const toolLabels = new Map([
  ['cordis', 'Used Cordis'],
  ['js', 'Ran JavaScript'],
  ['js reset', 'Reset JavaScript'],
  ['subAgentActivity', 'Subagent activity'],
  ['collabAgentToolCall', 'Agent coordination'],
  ['spawnAgent', 'Started a subagent'],
  ['spawn agent', 'Started a subagent'],
  ['sendInput', 'Sent a message to a subagent'],
  ['sendMessage', 'Sent a message'],
  ['followupTask', 'Assigned a follow-up'],
  ['interruptAgent', 'Interrupted a subagent'],
  ['listAgents', 'Listed subagents'],
  ['wait', 'Waited'],
  ['waitAgent', 'Waited for a subagent'],
  ['wait agent', 'Waited for a subagent'],
  ['closeAgent', 'Closed a subagent'],
  ['resumeAgent', 'Resumed a subagent'],
  ['update plan', 'Updated the plan'],
  ['request user input', 'Asked a question'],
  ['mcpToolCall', 'MCP tool call'],
  ['dynamicToolCall', 'Tool call'],
  ['functionCallOutput', 'Tool output'],
  ['hookPrompt', 'Hook prompt'],
  ['plan', 'Updated the plan'],
  ['imageGeneration', 'Image generation'],
  ['enteredReviewMode', 'Started review'],
  ['exitedReviewMode', 'Finished review'],
  ['tool', 'Tool call'],
])

export function toolActivityTitle(title: string): string {
  if (!title.startsWith('Used ')) return title
  const name = title.slice(5)
  const label = toolLabels.get(name)
  if (label) return label
  if (!/^[a-z][A-Za-z]+$/.test(name)) return title
  return title.replace(/([a-z])([A-Z][a-z])/g, (_, left, right) => (
    `${left} ${right.toLowerCase()}`
  ))
}

export function toolGroupLabel(titles: string[], count: number): string {
  const first = titles[0]!
  if (count === 1) return first
  if (titles.length === 1) {
    if (first === 'Ran a command') return `Ran ${count} commands`
    if (first === 'Subagent activity') return `${count} subagent updates`
    return `${first} · ${count} calls`
  }
  if (titles.length > 2 || count > titles.length) return `${count} actions`
  const second = titles[1]!
  if (/^(Used|Ran|Read|Searched|Edited|Viewed)\b/.test(second)) {
    return `${first}, ${second.charAt(0).toLowerCase()}${second.slice(1)}`
  }
  return titles.join(' · ')
}
