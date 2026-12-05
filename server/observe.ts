// Tracing to Zespan (https://zespan.com) over OTLP/JSON. Off, and free, unless ZESPAN_API_KEY is set.
//
// One trace per turn: a `turn` span, with a `list_tools` span, a `chat` span for each model call and an
// `execute_tool` span for each tool call under it. The attribute names are OpenTelemetry's GenAI ones, which Zespan
// reads for the model, the tokens, the tool and the session.
//
// By default only figures leave the server: the model, tokens, milliseconds, tool names, the outcome. Never the model
// key, the turn token or any text. ZESPAN_CAPTURE_TEXT=on adds the prompts, the answers and the tools' inputs and
// results, for a demo or a debugging session.
//
// Wiring it in (server/main.ts), with the loop left as it is:
//
//   const observer = observerFromEnv((name) => Deno.env.get(name))            // once, at start
//   const trace = observer.turn({ provider: request.provider, inputKind: request.input.kind, sessionId })
//   const events = runTurn(request, { provider: trace.provider(provider), tools: trace.tools(tools) })
//   try { for await (const event of events) { trace.event(event); send(event) } } finally { trace.end() }

import { parseVerdict } from './guard.ts'
import type { AgentEvent, Message, ProviderConfig, ToolCall, ToolResult, ToolSpec } from './types.ts'

/** A provider, as server/providers makes it. */
export interface ProviderLike {
  complete(input: CompleteInput): Promise<CompleteOutput>
  stream?(input: CompleteInput, onText: (piece: string) => void): Promise<CompleteOutput>
}

interface CompleteInput {
  system: string
  messages: Message[]
  tools: ToolSpec[]
  maxTokens: number
  signal: AbortSignal
  model?: string
}

interface CompleteOutput {
  text: string
  toolCalls: ToolCall[]
  usage: { input: number; output: number; cost?: number | null }
  servedBy: string | null
}

/** The tool client, as server/toolClient.ts makes it. */
export interface ToolsLike {
  list(): Promise<ToolSpec[]>
  call(name: string, input: Record<string, unknown>): Promise<ToolResult>
}

export interface ObserveOptions {
  apiKey?: string // no key: nothing is recorded and nothing is sent
  baseUrl?: string // default https://api.zespan.com
  captureText?: boolean // default false: figures only
  environment?: string // default 'development'
  serviceName?: string // default 'playverse-ai'
  agentName?: string // default 'pixel'
  fetch?: typeof fetch
  now?: () => number // milliseconds since 1970, fractions allowed
  warn?: (line: string) => void
}

export interface TurnInfo {
  provider: ProviderConfig
  inputKind: 'say' | 'confirmed'
  sessionId?: string // groups the turns of one conversation
  userId?: string // an id the app chooses; never a name, a phone number or an email address
}

export interface TurnTrace {
  provider(inner: ProviderLike): ProviderLike
  /** The provider the guard calls: each call is a `guard <model>` span, not a `chat` one. */
  guardProvider(inner: ProviderLike): ProviderLike
  tools(inner: ToolsLike): ToolsLike
  event(event: AgentEvent): void
  end(): void // sends the trace; safe to call twice
}

export interface Observer {
  enabled: boolean
  turn(info: TurnInfo): TurnTrace
  /** Waits for what is being sent. For tests, scripts and shutting down. */
  flush(): Promise<void>
  stats(): { sent: number; failed: number; lastProblem: string | null }
}

const DEFAULT_BASE_URL = 'https://api.zespan.com'
const SEND_TIMEOUT_MS = 5000
const TEXT_LIMIT = 4000 // characters of one piece of text; longer is cut
const MAX_DOCUMENTS = 50 // documents of one retrieval that are listed
const KIND_INTERNAL = 1
const KIND_CLIENT = 3
const STATUS_ERROR = 2

type Value = string | number | boolean | string[]
type Attributes = Record<string, Value | undefined>

interface Span {
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  start: number
  end: number | null
  attributes: Attributes
  error: string | null
}

export function observerFromEnv(env: (name: string) => string | undefined): Observer {
  return makeObserver({
    apiKey: env('ZESPAN_API_KEY'),
    baseUrl: env('ZESPAN_BASE_URL'),
    captureText: env('ZESPAN_CAPTURE_TEXT') === 'on',
    environment: env('ZESPAN_ENVIRONMENT'),
  })
}

export function makeObserver(options: ObserveOptions = {}): Observer {
  const given = options.apiKey?.trim()
  if (!given) return OFF
  const apiKey: string = given

  const url = `${(options.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')}/v1/traces`
  const captureText = options.captureText ?? false
  const agentName = options.agentName ?? 'pixel'
  const send = options.fetch ?? fetch
  const now = options.now ?? (() => performance.timeOrigin + performance.now())
  const warn = options.warn ?? ((line: string) => console.warn(line))
  const resource = toAttributes({
    'service.name': options.serviceName ?? 'playverse-ai',
    'deployment.environment': options.environment?.trim() || 'development',
  })

  const sending = new Set<Promise<void>>()
  let sent = 0
  let failed = 0
  let lastProblem: string | null = null

  function problem(what: string, count: number) {
    failed += count
    if (what !== lastProblem) warn(`zespan: ${count} spans not recorded (${what})`)
    lastProblem = what
  }

  async function exportSpans(traceId: string, spans: Span[]) {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: resource },
          scopeSpans: [{ scope: { name: 'playverse-ai' }, spans: spans.map((span) => toOtlp(traceId, span)) }],
        },
      ],
    })
    try {
      const response = await send(url, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
      const answer = await response.text()
      if (!response.ok) return problem(`HTTP ${response.status}`, spans.length)
      const rejected = rejectedSpans(answer)
      if (rejected > 0) problem('rejected by Zespan', rejected)
      else lastProblem = null
      sent += spans.length - rejected
    } catch {
      // Tracing must never break a turn, and the error may hold the address: the reason is not passed on.
      problem('no answer', spans.length)
    }
  }

  function turn(info: TurnInfo): TurnTrace {
    const traceId = hex(16)
    const spans: Span[] = []
    const shared: Attributes = { 'session.id': info.sessionId, 'user.id': info.userId }
    const model = info.provider.model
    let ended = false
    let modelCalls = 0
    let toolCalls = 0
    const retrievalTools = new Set<string>() // names of the listed tools whose spec says kind: 'retrieval'

    function open(name: string, kind: number, attributes: Attributes, parent?: Span): Span {
      const span: Span = {
        spanId: hex(8),
        parentSpanId: parent?.spanId,
        name,
        kind,
        start: now(),
        end: null,
        attributes: { ...shared, ...attributes },
        error: null,
      }
      spans.push(span)
      return span
    }

    // A span is closed once: an answer that comes after the turn has ended changes nothing.
    function close(span: Span, attributes: Attributes = {}, error: string | null = null) {
      if (span.end !== null) return
      span.end = now()
      Object.assign(span.attributes, attributes)
      span.error = error
    }

    // The retrieval span: a child of the tool's span, with the documents' ids and scores. Never the chunks' text.
    function traceRetrieval(parent: Span, name: string, input: Record<string, unknown>, result: ToolResult) {
      if (!result.ok || !('data' in result)) return
      const found = retrievalOf(result.data)
      if (!found) return
      const store = typeof found.store === 'string' && found.store ? found.store : name
      const asked = numberOf(input.top_k) ?? numberOf(input.count)
      const documents = found.results.slice(0, MAX_DOCUMENTS).map(({ id, score }) => ({ id, score }))
      const embedMs = numberOf(found.timing?.embedMs)
      const searchMs = numberOf(found.timing?.searchMs)
      const span = open(
        `retrieval ${store}`,
        KIND_INTERNAL,
        {
          'gen_ai.operation.name': 'retrieval',
          'zespan.span_kind': 'retriever',
          'gen_ai.data_source.id': store,
          'zespan.retrieval.store': store,
          'zespan.retrieval.top_k': asked ?? found.results.length,
          'zespan.retrieval.returned': found.results.length,
          'zespan.retrieval.empty': found.results.length === 0,
          'zespan.retrieval.doc_ids': documents.map((item) => item.id),
          'zespan.retrieval.doc_scores': documents.map((item) => String(item.score)),
          'gen_ai.retrieval.documents': JSON.stringify(documents),
          'retrieval.covered': found.covered,
          'retrieval.embedding_model': typeof found.model === 'string' ? found.model : undefined,
          'retrieval.embed_ms': embedMs,
          'retrieval.search_ms': searchMs,
          ...(captureText && typeof input.query === 'string' && { 'gen_ai.retrieval.query.text': clip(input.query) }),
        },
        parent,
      )
      // The times are the tool span's, unless the tool says how long it took.
      span.start = parent.start
      const took = (embedMs ?? 0) + (searchMs ?? 0)
      close(span)
      span.end = embedMs !== undefined || searchMs !== undefined ? span.start + took : (parent.end ?? span.start)
    }

    const root = open('turn', KIND_INTERNAL, {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': agentName,
      'turn.input': info.inputKind,
    })
    let outcome: Attributes = { 'turn.outcome': 'cut_short' }
    let failure: string | null = null

    return {
      provider: (inner) => {
        const traced = (input: CompleteInput, run: () => Promise<CompleteOutput>) => {
          modelCalls += 1
          const span = open(
            `chat ${model}`,
            KIND_CLIENT,
            {
              'gen_ai.operation.name': 'chat',
              'gen_ai.request.model': model,
              'gen_ai.provider.name': providerName(info.provider),
              'server.address': hostOf(info.provider),
              'gen_ai.request.max_tokens': input.maxTokens,
              ...(captureText && {
                'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: clip(input.system) }]),
                'gen_ai.input.messages': JSON.stringify(input.messages.map(messageParts)),
              }),
            },
            root,
          )
          return run().then((answer) => {
            close(span, {
              'gen_ai.usage.input_tokens': answer.usage.input,
              'gen_ai.usage.output_tokens': answer.usage.output,
              'gen_ai.usage.cost': answer.usage.cost ?? undefined,
              'gen_ai.response.finish_reasons': [answer.toolCalls.length > 0 ? 'tool_calls' : 'stop'],
              'agent.served_by': answer.servedBy ?? undefined,
              'agent.tool_calls_asked': answer.toolCalls.length,
              ...(captureText && {
                'gen_ai.output.messages': JSON.stringify([
                  messageParts({ role: 'assistant', text: answer.text, toolCalls: answer.toolCalls }),
                ]),
              }),
            })
            return answer
          }, (error) => {
            close(span, { 'error.type': errorName(error) }, errorName(error))
            throw error
          })
        }
        const wrapped: ProviderLike = { complete: (input) => traced(input, () => inner.complete(input)) }
        if (inner.stream) {
          const stream = inner.stream.bind(inner)
          wrapped.stream = (input, onText) => traced(input, () => stream(input, onText))
        }
        return wrapped
      },

      guardProvider: (inner) => ({
        async complete(input) {
          const guardModel = input.model ?? model
          const span = open(
            `guard ${guardModel}`,
            KIND_CLIENT,
            {
              'gen_ai.operation.name': 'chat',
              'zespan.span_kind': 'guardrail',
              'gen_ai.request.model': guardModel,
              'gen_ai.provider.name': providerName(info.provider),
              'server.address': hostOf(info.provider),
              'gen_ai.request.max_tokens': input.maxTokens,
              ...(captureText && { 'gen_ai.input.messages': JSON.stringify(input.messages.map(messageParts)) }),
            },
            root,
          )
          try {
            const answer = await inner.complete(input)
            close(span, {
              'guard.verdict': parseVerdict(answer.text) ?? 'failed',
              'gen_ai.usage.input_tokens': answer.usage.input,
              'gen_ai.usage.output_tokens': answer.usage.output,
              'gen_ai.usage.cost': answer.usage.cost ?? undefined,
              ...(captureText && { 'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: clip(answer.text) }] }]) }),
            })
            return answer
          } catch (error) {
            close(span, { 'guard.verdict': 'failed', 'error.type': errorName(error) }, errorName(error))
            throw error
          }
        },
      }),

      tools: (inner) => ({
        async list() {
          const span = open('list_tools', KIND_CLIENT, {}, root)
          try {
            const specs = await inner.list()
            for (const spec of specs) {
              if (spec.kind === 'retrieval') retrievalTools.add(spec.name)
              else retrievalTools.delete(spec.name)
            }
            close(span, { 'agent.tools_offered': specs.length })
            return specs
          } catch (error) {
            close(span, { 'error.type': errorName(error) }, errorName(error))
            throw error
          }
        },
        async call(name, input) {
          toolCalls += 1
          const span = open(
            `execute_tool ${name}`,
            KIND_INTERNAL,
            {
              'gen_ai.operation.name': 'execute_tool',
              'gen_ai.tool.name': name,
              ...(captureText && { 'gen_ai.tool.call.arguments': clip(JSON.stringify(input)) }),
            },
            root,
          )
          try {
            const result = await inner.call(name, input)
            close(
              span,
              {
                'agent.tool.ok': result.ok,
                'agent.tool.needs_confirmation': result.ok && 'needsConfirmation' in result,
                'error.type': result.ok ? undefined : result.code,
                ...(captureText && { 'gen_ai.tool.call.result': clip(JSON.stringify(result)) }),
              },
              result.ok ? null : result.code,
            )
            if (retrievalTools.has(name)) {
              try {
                traceRetrieval(span, name, input, result)
              } catch {
                // Tracing must never break a turn.
              }
            }
            return result
          } catch (error) {
            close(span, { 'error.type': errorName(error) }, errorName(error))
            throw error
          }
        },
      }),

      event(event) {
        if (event.type === 'done') {
          outcome = {
            'turn.outcome': event.outcome,
            'turn.served_by': event.servedBy ?? undefined,
            'turn.tools': event.toolNames,
            // Named apart from gen_ai.usage.*, so the turn's total is not counted again as a model call.
            'turn.input_tokens': event.usage.input,
            'turn.output_tokens': event.usage.output,
            'turn.cost_usd': event.usage.cost ?? undefined,
            'turn.redacted': event.redacted,
            'turn.blocked': event.outcome === 'blocked',
          }
        } else if (event.type === 'error') {
          outcome = { 'turn.outcome': 'error', 'error.type': event.code }
          failure = event.code
        } else if (event.type === 'text' && captureText) {
          root.attributes['turn.answer'] = clip(event.text)
        }
      },

      end() {
        if (ended) return
        ended = true
        for (const span of spans) if (span !== root) close(span, { 'turn.cut_short': true }, 'cut_short')
        close(root, { ...outcome, 'turn.model_calls': modelCalls, 'turn.tool_calls': toolCalls }, failure)
        const work = exportSpans(traceId, spans).finally(() => sending.delete(work))
        sending.add(work)
      },
    }
  }

  return {
    enabled: true,
    turn,
    flush: async () => {
      await Promise.all([...sending])
    },
    stats: () => ({ sent, failed, lastProblem }),
  }
}

/** What the server uses when no key is set: the provider and the tools pass through untouched. */
const OFF: Observer = {
  enabled: false,
  turn: () => ({ provider: (inner) => inner, guardProvider: (inner) => inner, tools: (inner) => inner, event: () => {}, end: () => {} }),
  flush: () => Promise.resolve(),
  stats: () => ({ sent: 0, failed: 0, lastProblem: null }),
}

function toOtlp(traceId: string, span: Span) {
  return {
    traceId,
    spanId: span.spanId,
    ...(span.parentSpanId && { parentSpanId: span.parentSpanId }),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: nanos(span.start),
    endTimeUnixNano: nanos(span.end ?? span.start),
    attributes: toAttributes(span.attributes),
    status: span.error === null ? {} : { code: STATUS_ERROR, message: span.error },
  }
}

function toAttributes(attributes: Attributes) {
  const list: { key: string; value: Record<string, unknown> }[] = []
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue
    if (typeof value === 'string') list.push({ key, value: { stringValue: value } })
    else if (typeof value === 'boolean') list.push({ key, value: { boolValue: value } })
    else if (typeof value === 'number') {
      list.push({ key, value: Number.isInteger(value) ? { intValue: value } : { doubleValue: value } })
    } else list.push({ key, value: { arrayValue: { values: value.map((item) => ({ stringValue: item })) } } })
  }
  return list
}

/** A message as OpenTelemetry's GenAI convention writes it: a role and its parts. */
function messageParts(message: Message) {
  if (message.role === 'user') return { role: 'user', parts: [{ type: 'text', content: clip(message.text) }] }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      parts: [{ type: 'tool_call_response', id: message.toolCallId, response: clip(JSON.stringify(message.result)) }],
    }
  }
  return {
    role: 'assistant',
    parts: [
      ...(message.text ? [{ type: 'text', content: clip(message.text) }] : []),
      ...(message.toolCalls ?? []).map((call) => ({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        arguments: call.input,
      })),
    ],
  }
}

/** Zespan reads the provider from a model written 'provider/model' by itself; otherwise the host says who it is. */
function providerName(config: ProviderConfig): string | undefined {
  if (config.kind === 'bedrock') return 'aws.bedrock'
  return config.model.includes('/') ? undefined : hostOf(config)
}

function hostOf(config: ProviderConfig): string | undefined {
  if (config.kind !== 'openai') return undefined
  try {
    return new URL(config.baseUrl).hostname
  } catch {
    return undefined
  }
}

function rejectedSpans(answer: string): number {
  try {
    const count = Number(JSON.parse(answer)?.partialSuccess?.rejectedSpans ?? 0)
    return Number.isFinite(count) ? count : 0
  } catch {
    return 0
  }
}

/** Only the error's kind, never its message: a message may hold a request or an address. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'error'
}

interface Retrieval {
  covered: boolean
  results: { id: string; score: number }[]
  store?: unknown
  model?: unknown
  timing?: { embedMs?: unknown; searchMs?: unknown }
}

/** A tool's data, if it is of the retrieval shape: a boolean `covered` and results with an id and a score. */
function retrievalOf(data: unknown): Retrieval | null {
  if (typeof data !== 'object' || data === null) return null
  const { covered, results, timing } = data as Record<string, unknown>
  if (typeof covered !== 'boolean' || !Array.isArray(results)) return null
  for (const item of results) {
    if (typeof item !== 'object' || item === null) return null
    const { id, score } = item as Record<string, unknown>
    if (typeof id !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) return null
  }
  return {
    ...(data as object),
    covered,
    results,
    timing: typeof timing === 'object' && timing !== null ? timing : undefined,
  } as Retrieval
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clip(text: string): string {
  return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text
}

function nanos(ms: number): string {
  return `${BigInt(Math.round(ms * 1000)) * 1000n}`
}

function hex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
