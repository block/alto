import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, chown, link, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { applyEdits, findNodeAtLocation, parse, parseTree, type ParseError } from 'jsonc-parser'
import { isRecord } from '../../src/shared/protocol.js'
import { geminiReasoningAlias, geminiReasoningModels, geminiReasoningOption } from './gemini-reasoning-options.js'

function withAliases(source: string): string {
  const errors: ParseError[] = []
  const settings: unknown = parse(source, errors)
  if (errors.length || !isRecord(settings)) throw new Error('Cannot add Gemini reasoning aliases to invalid settings.json')
  const modelConfigs = settings.modelConfigs === undefined ? {} : settings.modelConfigs
  if (!isRecord(modelConfigs)) throw new Error('Gemini modelConfigs must be an object')
  const aliases = modelConfigs.customAliases === undefined ? {} : modelConfigs.customAliases
  const overrides = modelConfigs.customOverrides === undefined ? [] : modelConfigs.customOverrides
  if (!isRecord(aliases) || !Array.isArray(overrides)) throw new Error('Invalid Gemini customAliases or customOverrides')
  const baseAliases = isRecord(modelConfigs.aliases) ? modelConfigs.aliases : {}
  const allRules = [...(Array.isArray(modelConfigs.overrides) ? modelConfigs.overrides : []), ...overrides]
  const additions: Record<string, unknown> = {}
  const rules: unknown[] = []
  for (const model of geminiReasoningModels) {
    for (const { value } of geminiReasoningOption(model)!.options) {
      if (value === 'default') continue
      const alias = geminiReasoningAlias(model, value)
      const definition = { extends: 'chat-base', modelConfig: { model } }
      const rule = { match: { model: alias }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: value.toUpperCase() } } } }
      const matching = allRules.filter(entry => isRecord(entry) && isRecord(entry.match) && entry.match.model === alias)
      const existing = [baseAliases, aliases].filter(table => Object.hasOwn(table, alias))
      if (existing.some(table => !isDeepStrictEqual(table[alias], definition)) || matching.some(entry => !isDeepStrictEqual(entry, rule))) {
        throw new Error(`Conflicting Gemini model settings for ${alias}. Resolve the alias in settings.json before using Alto reasoning levels.`)
      }
      if (!existing.length) additions[alias] = definition
      if (!matching.length) rules.push(rule)
    }
  }
  if (!Object.keys(additions).length && !rules.length) return source
  const indent = /^[\t ]+(?=")/m.exec(source)?.[0] ?? '  '
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  // Insert immediately before the closing delimiter. Editing the old last
  // value would reformat it or move its trailing comment onto an Alto rule.
  const append = (path: string[], entries: Array<{ key?: string; value: unknown }>) => {
    if (!entries.length) return
    const parent = findNodeAtLocation(parseTree(source)!, path)!
    const last = parent.children?.at(-1)
    const close = parent.offset + parent.length - 1
    const lineStart = source.lastIndexOf('\n', close - 1) + 1
    const ownLine = /^[\t ]*$/.test(source.slice(lineStart, close))
    const base = ownLine ? source.slice(lineStart, close) : indent.repeat(path.length)
    const item = base + indent
    const block = entries.map(({ key, value }) => {
      const rendered = JSON.stringify(value, undefined, indent).replaceAll('\n', eol + item)
      return item + (key === undefined ? '' : JSON.stringify(key) + ': ') + rendered
    }).join(',' + eol)
    const edits = last ? [{ offset: last.offset + last.length, length: 0, content: ',' }] : []
    edits.push({ offset: ownLine ? lineStart : close, length: 0, content: (ownLine ? '' : eol) + block + eol + (ownLine ? '' : base) })
    source = applyEdits(source, edits)
  }
  if (settings.modelConfigs === undefined) {
    append([], [{ key: 'modelConfigs', value: { customAliases: additions, customOverrides: rules } }])
    return source
  }
  const fields: Array<{ key: string; value: unknown }> = []
  if (modelConfigs.customAliases === undefined) fields.push({ key: 'customAliases', value: additions })
  else append(['modelConfigs', 'customAliases'], Object.entries(additions).map(([key, value]) => ({ key, value })))
  if (modelConfigs.customOverrides === undefined) fields.push({ key: 'customOverrides', value: rules })
  else append(['modelConfigs', 'customOverrides'], rules.map(value => ({ value })))
  append(['modelConfigs'], fields)
  return source
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code
}

async function settingsFile(file: string) {
  let target: string
  try {
    target = await realpath(file)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
    if (await lstat(file).catch(error => { if (!hasCode(error, 'ENOENT')) throw error })) {
      throw new Error('The Gemini settings symlink points to a missing file')
    }
    return { target: join(await realpath(dirname(file)), basename(file)), source: '{}\n', info: undefined }
  }
  const info = await stat(target, { bigint: true })
  if (!info.isFile()) throw new Error('Gemini settings.json must be a regular file')
  return { target, source: await readFile(target, 'utf8'), info }
}

async function registerAliases(file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await settingsFile(file)
    const next = withAliases(before.source)
    if (next === before.source) return
    if (before.info) await access(before.target, constants.W_OK)
    const tmp = join(dirname(before.target), `.alto-gemini-${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, next, { flag: 'wx', mode: 0o600 })
      if (!before.info) {
        // Publish a new file without replacing one another process just created.
        try { await link(tmp, before.target) } catch (error) { if (hasCode(error, 'EEXIST')) continue; throw error }
        return
      }
      const tmpInfo = await stat(tmp, { bigint: true })
      if (tmpInfo.uid !== before.info.uid || tmpInfo.gid !== before.info.gid) {
        await chown(tmp, Number(before.info.uid), Number(before.info.gid))
      }
      await chmod(tmp, Number(before.info.mode & 0o7777n))
      // Re-read the target immediately before replacement. An editor may have
      // replaced either the settings file or its symlink while we prepared it.
      const current = await settingsFile(file)
      if (current.target !== before.target || current.source !== before.source || current.info?.ino !== before.info.ino ||
          current.info.ctimeNs !== before.info.ctimeNs) continue
      await rename(tmp, before.target)
      return
    } finally {
      await rm(tmp, { force: true })
    }
  }
  throw new Error('Gemini settings changed during alias registration. Retry after the other edit completes.')
}

const registrations = new Map<string, Promise<void>>()

export function ensureGeminiReasoningAliases(env: NodeJS.ProcessEnv): Promise<void> {
  const file = join(env.GEMINI_CLI_HOME || env.HOME || homedir(), '.gemini', 'settings.json')
  const existing = registrations.get(file)
  if (existing) return existing
  const pending = registerAliases(file).finally(() => registrations.delete(file))
  registrations.set(file, pending)
  return pending
}
