import { mkdtemp, mkdir, readFile, rm, stat, lstat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ensureGeminiReasoningAliases } from '../program/plugins/gemini-reasoning-settings.js'
import { geminiReasoningAlias } from '../program/plugins/gemini-reasoning-options.js'

const beforeReplace = vi.hoisted(() => vi.fn<() => Promise<void>>())
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, chmod: async (...args: Parameters<typeof fs.chmod>) => {
    await fs.chmod(...args)
    await beforeReplace()
  } }
})

let home: string
let settings: string
const install = () => ensureGeminiReasoningAliases({ GEMINI_CLI_HOME: home })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'alto-gemini-aliases-'))
  settings = join(home, '.gemini', 'settings.json')
  beforeReplace.mockReset()
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

it('adds aliases and matching per-alias thinking rules once across concurrent calls', async () => {
  await Promise.all([install(), install(), install()])
  const first = await readFile(settings, 'utf8')
  const info = await stat(settings, { bigint: true })
  const { customAliases, customOverrides } = parse(first).modelConfigs
  const model = 'gemini-4-carbon'
  const alias = geminiReasoningAlias(model, 'low')
  expect(customAliases[alias]).toEqual({ extends: 'chat-base', modelConfig: { model } })
  expect(customOverrides.filter((entry: { match: { model: string } }) => entry.match.model === alias)).toEqual([{
    match: { model: alias }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
  }])
  expect(info.mode & 0o777n).toBe(0o600n)
  await install()
  expect(await readFile(settings, 'utf8')).toBe(first)
  const after = await stat(settings, { bigint: true })
  expect(after.ino).toBe(info.ino)
  expect(after.mtimeNs).toBe(info.mtimeNs)
})

it('preserves the symlink, target permissions, comments, aliases, and unrelated overrides', async () => {
  await mkdir(join(home, '.gemini'))
  const target = join(home, 'managed-settings')
  const source = `{
  // Keep the user's settings.
  "general": {"previewFeatures":true},
  "modelConfigs": {
    "customAliases": {
      // Offline model
      "my-model": {"modelConfig":{"model":"gemini-custom"}}
    },
    "customOverrides": [
      // User preference
      {"match":{"model":"gemini-4-carbon"},"modelConfig":{"generateContentConfig":{"temperature":0.5}}}
    ]
  }
}
`
  await writeFile(target, source, { mode: 0o640 })
  await symlink(target, settings)
  await install()
  const updated = await readFile(target, 'utf8')
  expect((await lstat(settings)).isSymbolicLink()).toBe(true)
  expect((await stat(target)).mode & 0o777).toBe(0o640)
  for (const text of ["// Keep the user's settings.", '// Offline model', '// User preference', '"general": {"previewFeatures":true}']) {
    expect(updated).toContain(text)
  }
  const { modelConfigs } = parse(updated)
  expect(modelConfigs.customAliases['my-model']).toEqual({ modelConfig: { model: 'gemini-custom' } })
  expect(modelConfigs.customOverrides[0]).toEqual(parse(source).modelConfigs.customOverrides[0])
})

it('retries with the latest settings when another writer finishes during registration', async () => {
  await mkdir(join(home, '.gemini'))
  await writeFile(settings, '{}')
  beforeReplace.mockImplementationOnce(() => writeFile(settings, '{"general":{"previewFeatures":true}}'))
  await install()
  const saved = parse(await readFile(settings, 'utf8'))
  expect(saved.general).toEqual({ previewFeatures: true })
  expect(saved.modelConfigs.customAliases[geminiReasoningAlias('gemini-4-carbon', 'low')]).toBeDefined()
})

it.each(['alias', 'rule', 'baseAlias', 'baseRule', 'invalid'])('leaves the settings file intact on a conflicting or invalid %s', async kind => {
  await mkdir(join(home, '.gemini'))
  const alias = geminiReasoningAlias('gemini-4-carbon', 'low')
  const definition = { [alias]: { modelConfig: { model: 'user-model' } } }
  const rules = [{ match: { model: alias }, modelConfig: { generateContentConfig: { temperature: 0.1 } } }]
  const configurations = { alias: { customAliases: definition }, rule: { customOverrides: rules },
    baseAlias: { aliases: definition }, baseRule: { overrides: rules }, invalid: {} }
  const modelConfigs = configurations[kind as keyof typeof configurations]
  const original = kind === 'invalid' ? '{ broken JSON' : JSON.stringify({ modelConfigs })
  await writeFile(settings, original)
  await expect(install()).rejects.toThrow(/Invalid|invalid|Conflicting/)
  expect(await readFile(settings, 'utf8')).toBe(original)
})
