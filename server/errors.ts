// Errors that carry one of the contract's error codes, so the server can answer with the code and nothing else.

import type { ErrorCode } from './types.ts'

export class AgentError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'AgentError'
  }
}
