// What every model provider offers the loop: one model call, in the contract's own terms.

import type { Message, ToolCall, ToolSpec } from '../types.ts'

export interface Provider {
  complete(input: {
    system: string
    messages: Message[]
    tools: ToolSpec[]
    maxTokens: number
    signal: AbortSignal
  }): Promise<{ text: string; toolCalls: ToolCall[]; usage: { input: number; output: number }; servedBy: string | null }>
}

/** The provider answered with a non-2xx status. Carries the status only: never the key or the request body. */
export class ProviderError extends Error {
  constructor(readonly status: number) {
    super(`The model provider answered ${status}`)
    this.name = 'ProviderError'
  }
}
