// The agent's contract: what an app sends, what it gets back, and the tool protocol any app implements.

export type JsonSchema = Record<string, unknown>

export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

/** What an action tool returns instead of acting: the card the person confirms. */
export interface Proposal {
  action: string // the app's own name for the action, e.g. 'pause_session'
  args: Record<string, unknown> // exactly what the app will run after the tap
  summary: string // the card's sentence, e.g. 'Pause PC 12 (Ravi, 1 h 20 m played)?'
  spokenYes: boolean // false: the card needs a tap (an expense)
}

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: true; needsConfirmation: Proposal }
  | { ok: false; code: string; message: string; retryable?: boolean; candidates?: string[] }

export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; result: ToolResult }

export interface ToolSpec {
  name: string
  description: string
  input: JsonSchema // JSON Schema of the input object
  risk: 'read' | 'confirm'
  label: string // what Pixel shows while it runs, e.g. 'Checking the floor…'
}

export type ProviderConfig =
  | {
      kind: 'openai'
      baseUrl: string
      model: string
      apiKey: string
      onlyProviders?: string[] // OpenRouter only: provider: { only, allow_fallbacks: false }
    }
  | { kind: 'bedrock'; region: string; model: string; apiKey?: string; accessKeyId?: string; secretAccessKey?: string }

export interface TurnLimits {
  modelCalls: number // default 6
  toolCalls: number // default 8
  ms: number // default 25000
  outputTokens: number // default 1500, the whole turn
}

export type TurnInput =
  | { kind: 'say'; text: string }
  | { kind: 'confirmed'; toolCallId: string; ok: boolean; message: string }

export interface TurnRequest {
  provider: ProviderConfig
  system: string
  tools: { url: string; token: string }
  history: Message[]
  input: TurnInput
  limits?: Partial<TurnLimits>
}

export type ErrorCode = 'unauthorised' | 'bad_request' | 'tools_failed' | 'model_failed' | 'timeout'

export type AgentEvent =
  | { type: 'thinking' }
  | { type: 'tool_start'; name: string; label: string }
  | { type: 'tool_end'; name: string; ok: boolean }
  | { type: 'text'; text: string }
  | { type: 'confirm'; toolCallId: string; proposal: Proposal }
  | {
      type: 'done'
      history: Message[]
      outcome: 'answered' | 'confirm' | 'limit'
      usage: { input: number; output: number }
      model: string
      servedBy: string | null
      toolNames: string[]
    }
  | { type: 'error'; code: ErrorCode }

/** The answer to POST /v1/test. */
export type TestResult = { ok: true; servedBy: string | null; ms: number } | { ok: false; code: string; detail?: string }
