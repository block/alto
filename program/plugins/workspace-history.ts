import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord, type ThreadSummary } from '../../src/shared/protocol.js'
import { workspacePane, workspacePaneIds, type WorkspaceLayoutState } from './workspace-layout-state.js'
import type { NamedConversation, SavedTabSummary, WorkspaceHistoryService } from './workspace-history-api.js'

/** Keeps tab names after a rename, closure, restart, or navigation to another chat. */
export class WorkspaceHistory implements WorkspaceHistoryService {
  private readonly named = new Map<string, NamedConversation>()
  private openTabs: SavedTabSummary[] = []
  private saved = ''
  private revision = 0
  private savedRevision = -1

  constructor(private readonly file: string, private readonly publish: (records: NamedConversation[]) => void) {}

  async load(): Promise<void> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.conversations)) throw new Error('Invalid saved tab-name history')
      for (const entry of value.conversations) {
        if (!isRecord(entry) || !isRecord(entry.thread) || typeof entry.thread.id !== 'string'
          || typeof entry.thread.title !== 'string' || !Array.isArray(entry.titles)) continue
        this.named.set(entry.thread.id, {
          thread: entry.thread as unknown as ThreadSummary,
          titles: entry.titles.filter((title): title is string => typeof title === 'string' && Boolean(title.trim())),
        })
      }
      this.saved = this.serialize()
      this.savedRevision = this.revision
      this.publish(this.conversations())
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error
    }
  }

  conversations(): NamedConversation[] { return structuredClone([...this.named.values()]) }
  tabs(): SavedTabSummary[] { return structuredClone(this.openTabs) }

  observe(layout: WorkspaceLayoutState): void {
    this.openTabs = layout.views.map((view) => {
      const panes = workspacePaneIds(view.root).map((id) => workspacePane(view.root, id)!)
      for (const pane of panes) {
        if (!pane.thread) continue
        const prior = this.named.get(pane.thread.id)
        const name = view.name.trim()
        const addName = name && !/^(New chat(?: \d+)?|Untitled conversation)$/iu.test(name) && !prior?.titles.includes(name)
        // Status and streaming updates do not belong in the durable name index.
        const { status: _status, canAcceptDirectInput: _input, ...thread } = pane.thread
        if (prior && !addName && isDeepStrictEqual(prior.thread, thread)) continue
        const titles = prior?.titles ?? []
        this.named.set(thread.id, { thread, titles: addName ? [...titles, name] : titles })
        this.revision++
      }
      return {
        id: view.id, title: view.name, active: view.id === layout.activeViewId,
        panes: panes.map((pane) => ({ id: pane.id, kind: pane.kind ?? 'chat', ...(pane.thread ? { threadId: pane.thread.id } : {}) })),
      }
    })
  }

  private serialize(): string { return JSON.stringify({ version: 1, conversations: [...this.named.values()] }) }

  /** Called in the same write queue as the layout, before replacing that layout. */
  async save(): Promise<void> {
    // Switching tabs refreshes openTabs but normally leaves the durable
    // index untouched. Avoid serializing every previously closed chat.
    const revision = this.revision
    if (revision === this.savedRevision) return
    const content = this.serialize()
    if (content === this.saved) {
      this.savedRevision = revision
      return
    }
    await mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, content + '\n', { mode: 0o600 })
      await rename(temporary, this.file)
      this.saved = content
      this.savedRevision = revision
      this.publish(this.conversations())
    } finally { await rm(temporary, { force: true }).catch(() => undefined) }
  }
}
