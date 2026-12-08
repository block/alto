import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { geminiDeveloperApiCredential } from './gemini-model-catalog.js'

const exec = promisify(execFile)

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function findAntigravity(command: string, env: NodeJS.ProcessEnv, home: string): Promise<string | undefined> {
  // Keep explicit binaries and wrappers intact. Finder-launched Alto may lack the user's shell PATH.
  if (command !== 'agy') return await executable(command) ? command : undefined
  const windows = process.platform === 'win32'
  const name = windows ? 'agy.exe' : 'agy'
  const directories = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const defaultDir = windows ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin') : join(home, '.local', 'bin')
  for (const directory of [...directories, defaultDir]) {
    const candidate = resolve(directory, name)
    if (await executable(candidate)) return candidate
  }
  return undefined
}

async function nativeProvider(home: string): Promise<'gemini' | 'account' | 'default'> {
  try {
    const settings = JSON.parse(await readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'))
    if (settings.modelProvider === 'gemini') return 'gemini'
    return settings.modelProvider || settings.gcp?.project || settings.gcp?.location ? 'account' : 'default'
  } catch (error) {
    // Let the CLI report invalid settings or unreadable profiles without selecting an auth method for it.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'default' : 'account'
  }
}

async function hasMacAccount(): Promise<boolean> {
  for (const selector of [['-s', 'antigravity'], ['-l', 'Antigravity CLI']]) {
    try {
      // Metadata only. A locked or unavailable keychain should be handled by Antigravity itself.
      await exec('/usr/bin/security', ['find-generic-password', ...selector], { timeout: 2000, maxBuffer: 16 * 1024 })
      return true
    } catch (error) {
      if ((error as { code?: number }).code !== 44) return true // errSecItemNotFound
    }
  }
  return false
}

export async function prepareAntigravityLaunch(command: string, env: NodeJS.ProcessEnv, authMethod?: 'agent-platform'): Promise<{
  command: string
  env: NodeJS.ProcessEnv
  authenticateWithGeminiKey: boolean
}> {
  const home = env.HOME || env.USERPROFILE || homedir()
  const path = await findAntigravity(command, env, home)
  const launch = { command: path ?? command, env, authenticateWithGeminiKey: false }
  if (authMethod === 'agent-platform') {
    // The separate Vertex provider authenticates over ACP before opening any sessions.
    // Keep its ADC discovery and billing settings, and keep personal API keys out of its process.
    const enterpriseEnv: NodeJS.ProcessEnv = { ...env, AGY_ADC_AUTH: 'true' }
    delete enterpriseEnv.GEMINI_API_KEY
    delete enterpriseEnv.GOOGLE_API_KEY
    delete enterpriseEnv.GOOGLE_GEMINI_BASE_URL
    delete enterpriseEnv.GEMINI_CLI_CUSTOM_HEADERS
    return { ...launch, env: enterpriseEnv }
  }
  if (!path || !/^agy(?:\.exe)?$/i.test(basename(path)) || env.AGY_ADC_AUTH === 'true') return launch
  const provider = await nativeProvider(home)
  if (provider === 'account') return launch
  // ACP can authenticate with an explicitly supplied key if the agent asks. Cached native sessions get first use.
  if (env.GEMINI_API_KEY?.trim()) return { ...launch, authenticateWithGeminiKey: true }
  if (env.GEMINI_API_KEY !== undefined || env.GOOGLE_GEMINI_BASE_URL || env.GOOGLE_APPLICATION_CREDENTIALS) return launch
  if (provider === 'default' && (process.platform !== 'darwin' || await hasMacAccount())) return launch

  // Import only the old CLI's applicable Developer API key, never an OAuth token or gateway credential.
  // Missing/unavailable migration credentials leave all native Antigravity sign-in methods available.
  const credential = await geminiDeveloperApiCredential(env, AbortSignal.timeout(4000)).catch(() => undefined)
  return credential ? {
    command: path, env: { ...env, GEMINI_API_KEY: credential.key }, authenticateWithGeminiKey: true,
  } : launch
}
