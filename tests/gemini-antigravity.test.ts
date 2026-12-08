import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareAntigravityLaunch } from '../program/plugins/gemini-antigravity.js'
import { geminiDeveloperApiCredential } from '../program/plugins/gemini-model-catalog.js'

vi.mock('../program/plugins/gemini-model-catalog.js', () => ({ geminiDeveloperApiCredential: vi.fn() }))
const nativeKeychain = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile: nativeKeychain }))

let home: string
let env: NodeJS.ProcessEnv
let installed: string
let nativeSettings: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'alto-agy-launch-'))
  env = { HOME: home, LOCALAPPDATA: join(home, 'Local'), PATH: '' }
  const bin = process.platform === 'win32' ? join(home, 'Local/agy/bin') : join(home, '.local/bin')
  await mkdir(bin, { recursive: true })
  installed = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy')
  await writeFile(installed, '', { mode: 0o700 })
  await mkdir(join(home, '.gemini/antigravity-cli'), { recursive: true })
  nativeSettings = join(home, '.gemini/antigravity-cli/settings.json')
  vi.mocked(geminiDeveloperApiCredential).mockReset().mockResolvedValue({ key: 'fixture-only', version: 'v1beta' })
  nativeKeychain.mockReset()
})
afterEach(() => rm(home, { recursive: true, force: true }))

describe('Antigravity subprocess credentials and binary discovery', () => {
  it('finds a default installation outside PATH and limits migration credentials to a new child env', async () => {
    await writeFile(nativeSettings, JSON.stringify({ modelProvider: 'gemini' }))
    const launch = await prepareAntigravityLaunch('agy', env)
    expect(launch.command).toBe(installed)
    expect(launch.authenticateWithGeminiKey).toBe(true)
    expect(launch.env.GEMINI_API_KEY).toBe('fixture-only')
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(nativeKeychain).not.toHaveBeenCalled()
  })

  it('honors a supplied executable and an explicit environment key before migration', async () => {
    const pathBin = join(home, 'path-bin')
    await mkdir(pathBin)
    const alternative = join(pathBin, process.platform === 'win32' ? 'agy.exe' : 'agy')
    await writeFile(alternative, '', { mode: 0o700 })
    const explicit = { ...env, PATH: pathBin, GEMINI_API_KEY: 'explicit-fake' }
    expect(await prepareAntigravityLaunch('agy', explicit)).toMatchObject({
      command: alternative, env: explicit, authenticateWithGeminiKey: true,
    })
    expect((await prepareAntigravityLaunch(installed, explicit)).command).toBe(installed)
    expect(geminiDeveloperApiCredential).not.toHaveBeenCalled()
  })

  it('does not import a key for ADC, a custom endpoint, an unreadable native profile, or an unavailable binary', async () => {
    for (const override of [{ AGY_ADC_AUTH: 'true' }, { GOOGLE_GEMINI_BASE_URL: 'https://example.invalid' }]) {
      expect((await prepareAntigravityLaunch('agy', { ...env, ...override })).authenticateWithGeminiKey).toBe(false)
    }
    await writeFile(nativeSettings, '{')
    expect((await prepareAntigravityLaunch('agy', env)).authenticateWithGeminiKey).toBe(false)
    await rm(installed)
    expect(await prepareAntigravityLaunch('agy', env)).toEqual({ command: 'agy', env, authenticateWithGeminiKey: false })
    expect(geminiDeveloperApiCredential).not.toHaveBeenCalled()
    expect(nativeKeychain).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'darwin')('defers to a native Keychain account without retrieving its token', async () => {
    nativeKeychain.mockImplementation((_cmd, _args, _options, cb) => cb(null, '', ''))
    const launch = await prepareAntigravityLaunch('agy', env)
    expect(launch.authenticateWithGeminiKey).toBe(false)
    expect(launch.env.GEMINI_API_KEY).toBeUndefined()
    expect(nativeKeychain.mock.calls[0]?.[1]).toEqual(['find-generic-password', '-s', 'antigravity'])
    expect(geminiDeveloperApiCredential).not.toHaveBeenCalled()
  })

  it('forces native enterprise auth without copying personal credentials or introducing a quota project', async () => {
    await writeFile(nativeSettings, JSON.stringify({ modelProvider: 'gemini' }))
    const personal = { ...env, GEMINI_API_KEY: 'personal-key', GOOGLE_API_KEY: 'other-key',
      GOOGLE_GEMINI_BASE_URL: 'https://personal.invalid', GEMINI_CLI_CUSTOM_HEADERS: 'Authorization: fixture',
      AGY_ADC_AUTH: 'false', GOOGLE_CLOUD_PROJECT: 'vertex-project', GOOGLE_CLOUD_LOCATION: 'global',
      GOOGLE_APPLICATION_CREDENTIALS: '/existing/adc.json' }
    const launch = await prepareAntigravityLaunch('agy', personal, 'agent-platform')
    expect(launch).toMatchObject({ command: installed, authenticateWithGeminiKey: false })
    expect(launch.env).toEqual({ ...env, AGY_ADC_AUTH: 'true', GOOGLE_CLOUD_PROJECT: 'vertex-project',
      GOOGLE_CLOUD_LOCATION: 'global', GOOGLE_APPLICATION_CREDENTIALS: '/existing/adc.json' })
    expect(personal.GEMINI_API_KEY).toBe('personal-key')
    expect(nativeKeychain).not.toHaveBeenCalled()
    expect(geminiDeveloperApiCredential).not.toHaveBeenCalled()
  })
})
