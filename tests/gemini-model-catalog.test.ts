import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchGeminiChatModels } from '../program/plugins/gemini-model-catalog.js'

const request = vi.fn<typeof fetch>()
let home: string
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'alto-gemini-catalog-'))
  await mkdir(join(home, '.gemini'))
  env = {
    GEMINI_CLI_HOME: home,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, 'system.json'),
    GEMINI_API_KEY: 'test-key',
  }
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(home, { recursive: true, force: true })
})

function model(id: string, displayName = id) {
  return { name: 'models/' + id, displayName, supportedGenerationMethods: ['generateContent'] }
}

function fetchCatalog() {
  return fetchGeminiChatModels(env, new AbortController().signal)
}

describe('Gemini Developer API model catalog', () => {
  it('follows page tokens, deduplicates IDs and keeps general chat models under their provider names', async () => {
    const carbon = model('gemini-4-carbon', 'Gemini 4 Carbon')
    const multimodal = { ...model('gemini-next', 'Gemini Next'), description: 'Chat with image and audio input' }
    const pageUrls: URL[] = []
    request.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      pageUrls.push(url)
      expect(url.origin + url.pathname).toBe('https://generativelanguage.googleapis.com/v1beta/models')
      expect(init).toMatchObject({ headers: { 'x-goog-api-key': 'test-key' }, redirect: 'error' })
      return Response.json(url.searchParams.has('pageToken') ? { models: [carbon, multimodal] } : {
        models: [
          carbon, model('lyria-3'), model('gemini-4-image'), model('gemini-nano-banana-2.1'),
          model('gemini-3.8-flash-tts'), model('gemini-music'), model('gemini-native-audio-latest'),
          model('gemini-live-preview'), model('gemini-embedding-2'),
          { ...model('gemini-query-only'), supportedGenerationMethods: ['countTokens'] },
        ],
        nextPageToken: 'page 2 / token',
      })
    })
    await expect(fetchCatalog()).resolves.toEqual([
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { value: 'gemini-next', name: 'Gemini Next' },
    ])
    expect(pageUrls.map(url => url.searchParams.get('pageToken'))).toEqual([null, 'page 2 / token'])
    expect(pageUrls[1]?.searchParams.get('pageSize')).toBe(pageUrls[0]?.searchParams.get('pageSize'))
  })

  it('uses the native ACP choices for custom endpoints or a managed alternative auth method', async () => {
    await writeFile(join(home, '.gemini/settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }))
    env.GOOGLE_GEMINI_BASE_URL = 'https://gateway.example'
    await expect(fetchCatalog()).resolves.toEqual([])
    delete env.GOOGLE_GEMINI_BASE_URL
    await writeFile(join(home, 'system.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }))
    await expect(fetchCatalog()).resolves.toEqual([])
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects the entire refresh when a later page fails', async () => {
    request.mockResolvedValueOnce(Response.json({ models: [model('gemini-4-carbon')], nextPageToken: 'more' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(fetchCatalog()).rejects.toThrow('HTTP 503')
    expect(request).toHaveBeenCalledTimes(2)
  })
})
