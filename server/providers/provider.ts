// What every model provider offers the loop: one model call, in the contract's own terms.

import type { Message, ToolCall, ToolSpec } from '../types.ts'

export interface CompleteInput {
  system: string
  messages: Message[]
  tools: ToolSpec[]
  maxTokens: number
  signal: AbortSignal
  model?: string // asks for another model on the same provider config (the guard's)
}

export interface CompleteResult {
  text: string
  toolCalls: ToolCall[]
  /** cost: OpenRouter's usage.cost in dollars; null or absent when the provider sent none. */
  usage: { input: number; output: number; cost?: number | null }
  servedBy: string | null
}

export interface Provider {
  complete(input: CompleteInput): Promise<CompleteResult>
  /** Same as `complete`, calling `onText` with each piece of the answer's words as it arrives. */
  stream?(input: CompleteInput, onText: (piece: string) => void): Promise<CompleteResult>
}

/** The provider answered with a non-2xx status. Carries the status only: never the key or the request body. */
export class ProviderError extends Error {
  constructor(readonly status: number) {
    super(`The model provider answered ${status}`)
    this.name = 'ProviderError'
  }
}
