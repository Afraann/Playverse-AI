// The agent's contract: what an app sends, what it gets back, and the tool protocol any app implements.

export type JsonSchema = Record<string, unknown>

export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

/** What an action tool returns instead of acting: the card the person confirms. */
export interface Proposal {
  id: string // made by the app; the app runs exactly this proposal on confirm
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
  always?: boolean // given to the voice model in every brain, once, and never to the deep brain
  label: string // what Pixel shows while it runs, e.g. 'Checking the floor…'
  kind?: 'retrieval' // the tool searches a knowledge store; its result is traced as a retrieval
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
  /** A cheap check of what the person typed, before the model. A blocked message gets the reply for its reason. */
  guard?: {
    model: string
    replies: { off_topic: string; abuse: string; override: string; pressure?: string } // pressure missing: the override reply
    context?: number // how many earlier person messages the guard sees; default 3, at most 10
  }
  /** Send the answer's words as `text_delta` events while they are written. */
  stream?: boolean
  /** Check every answer before it is sent (numbers, key-shaped strings, tool names hidden), with or without a guard. */
  redact?: boolean
}

export type GuardVerdict = 'ok' | 'off_topic' | 'abuse' | 'override' | 'pressure'
export type BlockReason = Exclude<GuardVerdict, 'ok'>

/** What the guard's own model call used. cost is OpenRouter's usage.cost in dollars, null when none was sent. */
export interface CallUsage {
  input: number
  output: number
  cost: number | null
}

export type ErrorCode = 'unauthorised' | 'bad_request' | 'tools_failed' | 'model_failed' | 'timeout'

export type AgentEvent =
  | { type: 'thinking' }
  | { type: 'tool_start'; name: string; label: string }
  | { type: 'tool_end'; name: string; ok: boolean }
  | { type: 'text'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'blocked'; reason: BlockReason }
  | { type: 'confirm'; toolCallId: string; proposal: Proposal }
  | {
      type: 'done'
      history: Message[]
      outcome: 'answered' | 'confirm' | 'limit' | 'blocked'
      usage: CallUsage // the turn's model calls, not the guard's
      model: string
      servedBy: string | null
      toolNames: string[]
      guard: { verdict: GuardVerdict | 'failed' | 'off'; usage: CallUsage | null; ms: number }
      redacted: number // strings hidden from the answer
    }
  | { type: 'error'; code: ErrorCode }

export interface ModelChoice {
  provider: string
  config: Record<string, unknown> // HeyKoala's own shape
}

export type Brain = 'direct' | 'delegate' | 'hybrid'

export interface VoiceSettings {
  brain: Brain
  directTools: string[] // hybrid only
  llm: ModelChoice
  stt?: ModelChoice
  tts?: ModelChoice
  system: string // the app's prompt for the voice model
  firstMessage: string
  thinkingSound: boolean
  backgroundSound: boolean
  maxCallSeconds: number
  maxSilenceSeconds: number
  inactivitySeconds?: number
  inactivityMessage?: string
  recordingDisclosure?: boolean // phone only
  extra?: Record<string, unknown> // merged into HeyKoala's config last
}

export interface VoiceSession {
  voice: VoiceSettings
  tools: { url: string; token: string } // the app's tool server and the call token
  deep?: { provider: ProviderConfig; system: string; limits?: Partial<TurnLimits> } // required unless brain is 'direct'
  events?: { url: string; token: string } // where the call's end is reported
  limits?: { toolCalls?: number } // per call; default 40
}

export interface VoiceStartRequest extends VoiceSession {
  callId: string // made by the app: 32 hex characters
  heykoala: { baseUrl: string; apiKey: string }
  participant: { name: string; identity: string }
}

export interface VoiceStartResult {
  token: string
  roomName: string
  callId: string
}

/** What the gateway answers HeyKoala's tool calls with. Always HTTP 200. */
export type VoiceToolAnswer =
  | { ok: true; data: unknown }
  | { ok: true; say: string } // ask_pixel, confirm_action
  | { ok: true; awaiting: 'yes_or_no' | 'tap'; say: string } // an action was proposed
  | { ok: false; code: string; say: string } // say = what Pixel should tell the person

/** The answer to POST /v1/test. */
export type TestResult = { ok: true; servedBy: string | null; ms: number } | { ok: false; code: string; detail?: string }
