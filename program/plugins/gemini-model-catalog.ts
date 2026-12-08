import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseEnv, promisify } from 'node:util'

const run = promisify(execFile)
const apiKeyAuth = 'gemini-api-key'
// The API lists specialized generators alongside chat models and gives both generateContent.
// Match families in the model ID so multimodal input support in a chat model's description is preserved.
const specializedModel = /(?:^|-)(?:tts|audio|live|music|embeddings?|image|nano-banana|omni|transcribe|robotics|computer-use)(?:-|$)/i

async function optionalFile(path: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    return await readFile(path, { encoding: 'utf8', signal })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

type AuthSettings = { selectedType?: string; enforcedType?: string; useExternal?: boolean }

async function readAuthSettings(path: string, signal: AbortSignal): Promise<AuthSettings> {
  const source = await optionalFile(path, signal)
  if (source === undefined) return {}
  try {
    // The CLI accepts JSON with comments. Keep quoted strings intact, including URLs.
    const json = source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, part => part.startsWith('"') ? part : ' ')
    return JSON.parse(json).security?.auth ?? {}
  } catch {
    throw new Error('Cannot read Gemini CLI authentication settings')
  }
}

async function keychainApiKey(signal: AbortSignal): Promise<string> {
  try {
    const { stdout } = await run('/usr/bin/security', [
      'find-generic-password', '-s', 'gemini-cli-api-key', '-a', 'default-api-key', '-w',
    ], { signal, encoding: 'utf8', maxBuffer: 64 * 1024 })
    const key = JSON.parse(stdout).token?.accessToken
    if (typeof key === 'string' && key.trim()) return key.trim()
  } catch {
    // execFile errors can contain stdout, and JSON syntax errors can quote their input.
    signal.throwIfAborted()
  }
  throw new Error('Gemini CLI API key unavailable from Keychain')
}

export async function geminiDeveloperApiCredential(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const home = env.GEMINI_CLI_HOME || env.HOME || homedir()
  const userDir = join(home, '.gemini')
  const systemDir = process.platform === 'darwin' ? '/Library/Application Support/GeminiCli'
    : process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli' : '/etc/gemini-cli'
  const systemPath = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || join(systemDir, 'settings.json')
  const [defaults, user, system, geminiDotenv] = await Promise.all([
    readAuthSettings(env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || join(dirname(systemPath), 'system-defaults.json'), signal),
    readAuthSettings(join(userDir, 'settings.json'), signal),
    readAuthSettings(systemPath, signal),
    optionalFile(join(userDir, '.env'), signal),
  ])
  // This is a provider-wide catalog. Read user-scoped configuration, never a project's secrets.
  const dotenv = geminiDotenv ?? await optionalFile(join(home, '.env'), signal)
  const effectiveEnv = { ...parseEnv(dotenv ?? ''), ...env }
  const auth = { ...defaults, ...user, ...system }
  const selectedType = system.selectedType ?? effectiveEnv.GEMINI_CLI_AUTH_OVERRIDE ?? auth.selectedType
  if (auth.useExternal || (selectedType && selectedType !== apiKeyAuth) ||
      (auth.enforcedType && auth.enforcedType !== apiKeyAuth) || effectiveEnv.GOOGLE_GEMINI_BASE_URL ||
      effectiveEnv.GEMINI_CLI_CUSTOM_HEADERS || effectiveEnv.GEMINI_API_KEY_AUTH_MECHANISM === 'bearer') return undefined
  if (!selectedType && (effectiveEnv.GOOGLE_GENAI_USE_VERTEXAI === 'true' || effectiveEnv.GOOGLE_GENAI_USE_GCA === 'true' ||
      effectiveEnv.GEMINI_CLI_USE_COMPUTE_ADC === 'true' || effectiveEnv.CLOUD_SHELL === 'true')) return undefined

  const version = effectiveEnv.GOOGLE_GENAI_API_VERSION || 'v1beta'
  if (!/^v\d+(?:(?:alpha|beta)\d*)?$/.test(version)) return undefined
  let key = effectiveEnv.GEMINI_API_KEY?.trim()
  if (!key) {
    if (selectedType !== apiKeyAuth || process.platform !== 'darwin' || effectiveEnv.GEMINI_FORCE_FILE_STORAGE === 'true') return undefined
    key = await keychainApiKey(signal)
  }
  return { key, version }
}

type CatalogOption = { value: string; name: string }
type CatalogPage = {
  models?: Array<{ name: string; displayName?: string; supportedGenerationMethods?: string[] }>
  nextPageToken?: string
}

export async function fetchGeminiChatModels(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<CatalogOption[]> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  deadline.throwIfAborted()
  const api = await geminiDeveloperApiCredential(env, deadline)
  if (!api) return []
  const url = new URL(`https://generativelanguage.googleapis.com/${api.version}/models`)
  url.searchParams.set('pageSize', '1000')
  const seenTokens = new Set<string>()
  const options = new Map<string, CatalogOption>()
  while (true) {
    const response = await fetch(url, { headers: { 'x-goog-api-key': api.key }, redirect: 'error', signal: deadline }).catch(() => {
      deadline.throwIfAborted()
      throw new Error('Could not fetch Gemini model catalog')
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Gemini model catalog returned HTTP ${response.status}`)
    }
    const page: CatalogPage = await response.json().catch(() => {
      deadline.throwIfAborted()
      throw new Error('Invalid JSON in Gemini model catalog')
    })
    if (!Array.isArray(page?.models)) throw new Error('Invalid Gemini model catalog')
    for (const model of page.models) {
      if (typeof model?.name !== 'string' || (model.displayName !== undefined && typeof model.displayName !== 'string') ||
          (model.supportedGenerationMethods !== undefined && !Array.isArray(model.supportedGenerationMethods))) {
        throw new Error('Invalid Gemini model in catalog')
      }
      const value = /^models\/(gemini-[\w.-]+)$/.exec(model.name)?.[1]
      if (!value || specializedModel.test(value) || !model.supportedGenerationMethods?.includes('generateContent')) continue
      options.set(value, { value, name: model.displayName || value })
    }
    const token = page.nextPageToken
    if (token === undefined || token === '') return [...options.values()]
    if (typeof token !== 'string' || seenTokens.has(token)) throw new Error('Invalid Gemini model catalog pagination')
    seenTokens.add(token)
    url.searchParams.set('pageToken', token)
  }
}
