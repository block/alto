import type { AgentConfigOption } from '../../src/server/services/agent-registry.js'

export const GEMINI_REASONING_ID = 'gemini-thinking'

// Only offer levels documented for the exact model. Unknown models retain the
// native CLI behavior until their supported levels are known.
const levelsByModel: Readonly<Record<string, readonly string[]>> = {
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
}
export const geminiReasoningModels = Object.keys(levelsByModel)

export function geminiReasoningOption(model: string, currentValue = 'default'): AgentConfigOption | undefined {
  if (!Object.hasOwn(levelsByModel, model)) return undefined
  const levels = levelsByModel[model]!
  return {
    id: GEMINI_REASONING_ID, name: 'Reasoning', category: 'thought_level',
    currentValue: levels.includes(currentValue) ? currentValue : 'default',
    options: [
      { value: 'default', name: 'Agent default' },
      ...levels.map(value => ({ value, name: value === 'xhigh' ? 'Extra high' : value[0]!.toUpperCase() + value.slice(1) })),
    ],
  }
}

export function geminiReasoningAlias(model: string, level: string): string {
  return level === 'default' ? model : `${model}-alto-thinking-${level}`
}

// The CLI can restore a saved model alias on session/load. Translate only
// the exact aliases that Alto registers back to their displayed model/level.
export function parseGeminiReasoningAlias(id: string): { model: string; level: string } | undefined {
  const [model, level, extra] = id.split('-alto-thinking-')
  if (extra !== undefined || !model || !level || !Object.hasOwn(levelsByModel, model)) return undefined
  return levelsByModel[model]!.includes(level) ? { model, level } : undefined
}
