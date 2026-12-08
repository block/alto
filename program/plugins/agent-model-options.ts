import type { AgentConfigOption } from '../../src/server/services/agent-registry.js'
import { GEMINI_REASONING_ID, geminiReasoningOption } from './gemini-reasoning-options.js'

const claudeEffort: AgentConfigOption = {
  id: 'effort', name: 'Reasoning', category: 'thought_level', currentValue: 'default',
  options: [
    { value: 'default', name: 'Agent default' },
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra high' },
    { value: 'max', name: 'Max' },
  ],
}

// Draft choices do not start the optional CLI or contact a model provider.
// Gemini CLI's legacy setter accepts explicit model IDs, including models
// newer than its built-in menu. Keep its advertised catalog when available.
const geminiModel: AgentConfigOption = {
  id: '__model', name: 'Model', category: 'model', allowCustom: true, currentValue: 'default',
  options: [
    { value: 'default', name: 'Agent default' },
    { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
    { value: 'auto', name: 'Auto' },
    { value: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
    { value: 'gemini-3-pro-preview', name: 'Gemini 3 Pro Preview' },
    { value: 'gemini-3-flash-preview', name: 'Gemini 3 Flash Preview' },
    { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { value: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
    { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { value: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
    { value: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite' },
  ],
}

function customModelConfig(agentId: string, config: AgentConfigOption[]): AgentConfigOption[] {
  if (agentId !== 'claude' || !config.some(option => option.category === 'model' && option.allowCustom === undefined)) return config
  return config.map(option => option.category === 'model' && option.allowCustom === undefined ? { ...option, allowCustom: true } : option)
}

export function legacyGeminiCliConfig(): AgentConfigOption[] {
  return [structuredClone(geminiModel)]
}

export function isGeminiProvider(id: string | undefined): boolean {
  return id === 'gemini' || id === 'gemini-vertex'
}

export function initialAgentConfig(agentId: string, known?: AgentConfigOption[]): AgentConfigOption[] {
  if (known !== undefined) return customModelConfig(agentId, structuredClone(known))
  if (agentId === 'gemini') return legacyGeminiCliConfig()
  if (agentId !== 'claude') return []
  // Draft choices must not start a remote machine. Validate both the version
  // and effort against the running agent before sending the first prompt.
  // https://code.claude.com/docs/en/model-config
  return [{ id: 'model', name: 'Model', category: 'model', allowCustom: true, currentValue: 'default', options: [
    { value: 'default', name: 'Agent default' },
    { value: 'claude-opus-5-5', name: 'Opus 5.5' },
    { value: 'opus', name: 'Opus (latest)' },
    { value: 'sonnet', name: 'Sonnet (latest)' },
    { value: 'haiku', name: 'Haiku (latest)' },
  ] }, structuredClone(claudeEffort)]
}

export function legacyAgentConfig(agentId: string, config: AgentConfigOption[]): AgentConfigOption[] {
  const model = config.find((option) => option.id === '__model')
  if (agentId !== 'gemini' || !model) return config
  model.allowCustom ??= true
  // The legacy setter accepts these explicit IDs even when the agent's menu
  // does not list them. Modern configOptions never pass through this path.
  for (const option of geminiModel.options) {
    if (option.value !== 'default' && !model.options.some((candidate) => candidate.value === option.value)) {
      model.options.push(structuredClone(option))
    }
  }
  return config
}

export function supportsGeminiThinking(model: AgentConfigOption): boolean {
  return 'geminiThinking' in model && model.geminiThinking === true
}

export function draftAgentConfig(agentId: string, config: AgentConfigOption[], selectedModel?: string): AgentConfigOption[] {
  config = customModelConfig(agentId, config)
  const model = config.find((option) => option.category === 'model')
  const value = selectedModel ?? model?.currentValue
  const choice = model?.options.find((option) => option.value === value)
  if (agentId === 'gemini' && model && supportsGeminiThinking(model)) {
    const effort = config.find((option) => option.id === GEMINI_REASONING_ID)
    const reasoning = choice && geminiReasoningOption(choice.value, choice.value === model.currentValue ? effort?.currentValue : undefined)
    const remaining = config.filter((option) => option.id !== GEMINI_REASONING_ID)
    return reasoning ? [...remaining, reasoning] : remaining
  }
  if (agentId !== 'claude') return config
  const family = /^(?:claude-)?(opus|sonnet|haiku)(?:$|[-\[])/i.exec(value ?? '')?.[1]?.toLowerCase()
    ?? /^(?:Claude )?(Opus|Sonnet|Haiku)\b/i.exec(choice?.name ?? '')?.[1]?.toLowerCase()
  const withoutEffort = config.filter((option) => option.category !== 'thought_level')
  if (family === 'haiku') return withoutEffort
  if (value === model?.currentValue && config.some((option) => option.category === 'thought_level')) return config
  if (family !== 'opus' && family !== 'sonnet') return withoutEffort
  const effort = structuredClone(claudeEffort)
  if (family === 'sonnet') effort.options = effort.options.filter((option) => !['xhigh', 'max'].includes(option.value))
  return [...withoutEffort, effort]
}

export function resolveDraftConfigValue(agentId: string, option: AgentConfigOption, value: string): string | undefined {
  const custom = option.category === 'model' && option.allowCustom === true
  if (custom) {
    if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
    value = value.trim()
    if (!value || value.length > 256) return undefined
  }
  if (option.options.some((candidate) => candidate.value === value)) return value
  if (isGeminiProvider(agentId) && (option.category === 'model' || option.category === 'thought_level')) {
    // The CLI used public model IDs and xhigh. Antigravity may assign different
    // wire values to the same displayed choice. Never guess between variants.
    const normalize = (s: string): string => {
      const label = s.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
      return option.category === 'thought_level' && ['xhigh', 'extra high', 'extra'].includes(label) ? 'extra' : label
    }
    const label = normalize(value)
    const matches = option.options.filter(candidate => normalize(candidate.name) === label || normalize(candidate.value) === label)
    return matches.length === 1 ? matches[0]!.value : matches.length === 0 && custom ? value : undefined
  }
  if (agentId !== 'claude' || option.category !== 'model') return custom ? value : undefined

  // Claude can advertise a generic family name with the exact version in its
  // description. Preserve the current context variant when both are offered.
  const versioned = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(value)
  const expectedName = versioned ? `${versioned[1]} ${versioned[2]}${versioned[3] ? `.${versioned[3]}` : ''}` : undefined
  const candidates = option.options.filter((candidate) => {
    const id = candidate.value.replace(/\[1m\]$/, '')
    if (id === value) return true
    const description = candidate.description?.toLowerCase() ?? ''
    return expectedName !== undefined && id === versioned![1] && (
      candidate.name.replace(/^Claude /i, '').toLowerCase() === expectedName
      || description === expectedName
      || description.startsWith(`${expectedName} · `)
      || description.startsWith(`${expectedName} with `)
    )
  })
  return candidates.find((candidate) => candidate.value === option.currentValue)?.value
    ?? (candidates.length === 1 ? candidates[0]!.value : undefined)
    ?? (custom ? value : undefined)
}
