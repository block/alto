import type { AgentConfigOption } from '../../src/server/services/agent-registry.js'

// Common forms include google-vertex/gemini-…, system.ai.gemini-… and
// openrouter/google/gemini-…. Also recognize a provider's display label
// when it publishes a deployment alias as its model ID.
export function isGeminiModel(value: string): boolean {
  return /(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/i.test(value)
}

function modelOption(option: AgentConfigOption): boolean {
  return option.category === 'model' || option.id === 'model' || option.id === '__model'
}

export function withoutGeminiModels(config: AgentConfigOption[]): AgentConfigOption[] {
  return config.map(option => modelOption(option) ? {
    ...option, options: option.options.filter(choice => !isGeminiModel(choice.value) && !isGeminiModel(choice.name)),
  } : option)
}

export function assertNonGeminiSelection(config: AgentConfigOption[]): void {
  for (const option of config.filter(modelOption)) {
    const selected = option.options.find(choice => choice.value === option.currentValue)
    if (isGeminiModel(option.currentValue) || (selected && isGeminiModel(selected.name))) {
      throw new Error('Gemini runs through Antigravity in Alto. Start a Gemini chat there or select another model for this chat.')
    }
  }
}
