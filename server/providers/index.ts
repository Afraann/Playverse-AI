// Picks the provider a turn asked for.

import { AgentError } from '../errors.ts'
import type { ProviderConfig } from '../types.ts'
import { openaiProvider } from './openai.ts'
import type { Provider } from './provider.ts'

export { type Provider, ProviderError } from './provider.ts'

export function makeProvider(config: ProviderConfig): Provider {
  if (config.kind === 'openai') return openaiProvider(config)
  // The Bedrock provider is the stretch, and it is not built.
  throw new AgentError('bad_request', 'provider kind not supported')
}
