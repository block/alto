import { describe, expect, it, vi } from 'vitest'
import type { ActivityItem } from '../program/plugins/ui/activity-presentation.js'
import { activitiesFromThread } from '../program/plugins/ui/history-model.js'
import {
  findTranscriptActivity,
  mergeTranscriptActivity,
  reconcileTranscriptSnapshot,
  sameTranscriptActivities,
} from '../program/plugins/ui/transcript.js'
import { activityTimestamp } from '../program/plugins/ui/values.js'

function command(id: string, content = ''): ActivityItem {
  return { id, kind: 'command', command: 'git status', title: 'Ran a command', content, timestamp: '' }
}

describe('transcript replay', () => {
  it('keeps row positions independent when an older snapshot branches after replacements', () => {
    const initial = mergeTranscriptActivity([], command('first'))
    const updated = mergeTranscriptActivity(initial, command('first', 'partial'))
    const branch = mergeTranscriptActivity(updated, command('second'))
    const other = mergeTranscriptActivity(initial, command('third'))
    const fromOther = mergeTranscriptActivity(other, command('second', 'other'))
    const fromBranch = mergeTranscriptActivity(branch, command('third', 'branch'))

    expect(initial).toEqual([command('first')])
    expect(updated).toEqual([command('first', 'partial')])
    expect(fromOther).toEqual([command('first'), command('third'), command('second', 'other')])
    expect(fromBranch).toEqual([command('first', 'partial'), command('second'), command('third', 'branch')])
    expect(mergeTranscriptActivity(updated, command('second'))).toEqual(branch)
    expect(findTranscriptActivity(initial, 'second')).toBeUndefined()
    expect(findTranscriptActivity(fromOther, 'second')).toBe(fromOther[2])
    expect(findTranscriptActivity(fromBranch, 'second')).toBe(fromBranch[1])
  })

  it('indexes legacy duplicate IDs once and still detects appends by the provider', () => {
    let reads = 0
    const image = { ...command('image'), get id() { reads++; return 'image' } }
    const caption = command('image', 'caption')
    const rows = [image, caption, command('tail')]
    expect(findTranscriptActivity(rows, 'image')).toBe(caption)
    const updated = mergeTranscriptActivity(rows, command('tail', 'more'))
    expect(findTranscriptActivity(updated, 'image')).toBe(caption)
    expect(reads).toBe(1)
    updated.push(command('later'))
    expect(findTranscriptActivity(updated, 'later')).toBe(updated[3])
  })

  it('finds a local prompt pushed by a provider after a snapshot was indexed', () => {
    const rows = mergeTranscriptActivity([], command('first'))
    const prompt: ActivityItem = { id: 'prompt', kind: 'user', title: 'You', timestamp: '', content: 'Go' }
    rows.push(prompt)
    expect(findTranscriptActivity(rows, prompt.id)).toBe(prompt)
    const updated = { ...prompt, content: 'Go ahead' }
    expect(mergeTranscriptActivity(rows, updated)).toEqual([command('first'), updated])
  })

  it('reuses equivalent wire data and detects nested edits, new metadata and row order', () => {
    const first = command('first', 'same output')
    const second: ActivityItem = {
      id: 'second', kind: 'agent', title: 'Assistant', timestamp: '', content: 'Choose',
      delivery: 'async', questions: [{ title: 'Proceed?', options: ['Yes', 'No'] }],
    }
    const current = [first, second]
    const identical = [{ ...first }, {
      ...second, questions: [{ options: ['Yes', 'No'], title: 'Proceed?' }],
    }]
    expect(sameTranscriptActivities(current, identical)).toBe(true)
    expect(reconcileTranscriptSnapshot(current, identical)).toBe(current)
    expect(sameTranscriptActivities(current, [second, first])).toBe(false)
    expect(sameTranscriptActivities(current, [first])).toBe(false)

    const edit = { ...second, questions: [{ title: 'Proceed?', options: ['Yes', 'Later'] }] }
    expect(sameTranscriptActivities(current, [first, edit])).toBe(false)
    const replayed = reconcileTranscriptSnapshot(current, [{ ...first }, edit])
    expect(replayed[0]).toBe(first)
    expect(replayed[1]).toBe(edit)
    const answered = { ...second, questionAnswers: ['Yes'] }
    expect(sameTranscriptActivities([second], [answered])).toBe(false)
    expect(sameTranscriptActivities([answered], [second])).toBe(false)
  })

  it('keeps a corrected invocation even when the command output is unchanged', () => {
    const previous = command('first', 'clean')
    const corrected = { ...previous, command: 'git status --short' }
    expect(sameTranscriptActivities([previous], [corrected])).toBe(false)
    expect(reconcileTranscriptSnapshot([previous], [corrected])[0]).toBe(corrected)
    expect(mergeTranscriptActivity([previous], corrected)).toEqual([corrected])
  })

  it('compares only saved fields, including JSON keys shared with the object prototype', () => {
    const plain = command('row')
    const extra = { ...plain, ...JSON.parse('{"__proto__":{}}') }
    expect(sameTranscriptActivities([extra], [plain])).toBe(false)
    expect(sameTranscriptActivities([plain], [extra])).toBe(false)
    expect(sameTranscriptActivities([extra], [structuredClone(extra)])).toBe(true)
  })

  it('compares output and nested patches without serializing either transcript', () => {
    const diff = '+a long line of output\n'.repeat(5_000)
    const files = [{ path: 'a.ts', kind: 'update' as const, additions: 5_000, deletions: 0, diff }]
    const previous = [command('first', diff), { ...command('second'), kind: 'file' as const, files }]
    const next = structuredClone(previous)
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      const equal = sameTranscriptActivities(previous, next)
      const reconciled = reconcileTranscriptSnapshot(previous, next)
      expect(stringify).not.toHaveBeenCalled()
      expect(equal).toBe(true)
      expect(reconciled).toBe(previous)
    } finally {
      stringify.mockRestore()
    }
  })
})

describe('transcript timestamps', () => {
  it('formats live timestamps once per local minute and refreshes when the offset changes', () => {
    const date = new Date('2026-03-04T05:06:00Z')
    const sameMinute = new Date(date.getTime() + 59_999)
    const nextMinute = new Date(date.getTime() + 60_000)
    const local = (value: Date) => value.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const labels = [local(date), local(nextMinute)]
    const format = vi.spyOn(Date.prototype, 'toLocaleTimeString')
    try {
      expect(activityTimestamp(date)).toBe(labels[0])
      expect(activityTimestamp(sameMinute)).toBe(labels[0])
      expect(format).toHaveBeenCalledTimes(1)
      expect(activityTimestamp(nextMinute)).toBe(labels[1])
      const moved = new Date(nextMinute)
      moved.getTimezoneOffset = () => nextMinute.getTimezoneOffset() + 60
      activityTimestamp(moved)
      expect(format).toHaveBeenCalledTimes(3)
      expect(activityTimestamp(new Date(NaN))).toBe('Invalid Date')
    } finally {
      format.mockRestore()
    }
  })

  it('shares history timestamps across traces and files while retaining the numeric hour format', () => {
    const createdAt = Date.parse('2026-03-04T05:06:00Z') / 1_000
    const trace = { id: 'cmd', kind: 'command' as const, title: 'Ran a command', text: 'result' }
    const before = new Date(createdAt * 1_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    const rows = activitiesFromThread({
      summary: { id: 'repo', title: 'Repo', preview: '', cwd: '/tmp', createdAt, updatedAt: createdAt },
      messages: [{
        role: 'agent', id: 'one', text: 'Done', createdAt,
        tracesBefore: [trace], tracesAfter: [{ ...trace, id: 'second' }],
        fileChanges: [{ path: 'a', kind: 'add', diff: '+hello' }],
      }, { role: 'user', id: 'two', text: 'Review' }],
    })
    expect(rows.map((row) => row.timestamp)).toEqual([before, before, before, before, ''])
  })
})
