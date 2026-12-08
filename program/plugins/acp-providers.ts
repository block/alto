import type { Context } from 'cordis'
import type { HarnessPlugin } from '../../src/server/plugin-api.js'
import type { AgentConfigOption } from '../../src/server/services/agent-registry.js'
import acpPlugin from './acp-provider.js'

export interface AcpProviderRegistrationConfig {
  id?: string
  label?: string
  command?: string
  module?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  setupHint?: string
  initialConfig?: AgentConfigOption[]
}

export interface AcpProviderRegistryService {
  register(owner: Context, config: AcpProviderRegistrationConfig): void
}

declare module 'cordis' {
  interface Context {
    acpProviders: AcpProviderRegistryService
  }
}

const acpProviders: HarnessPlugin = (ctx) => {
  ctx.provide('acpProviders', {
    register(owner: Context, config: AcpProviderRegistrationConfig) {
      owner.plugin(acpPlugin, config)
    },
  })
}

acpProviders.inject = ['agents']
acpProviders.provide = 'acpProviders'
export default acpProviders
