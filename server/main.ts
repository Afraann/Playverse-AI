// The agent server: POST /v1/turn (a turn as a stream of events), POST /v1/test (does the model call a tool?),
// GET /health. Every route but /health needs `Authorization: Bearer <AGENT_SERVER_TOKEN>`.
//
// Environment: AGENT_SERVER_TOKEN (required), ALLOWED_TOOL_ORIGINS (comma-separated), AGENT_HOST (default 127.0.0.1;
// 0.0.0.0 to be reached from Docker; the token check stays), ZESPAN_* (server/observe.ts; no key, no tracing).

import { AgentError } from './errors.ts'
import { runTurn } from './loop.ts'
import { observerFromEnv, type Observer } from './observe.ts'
import { makeProvider, ProviderError } from './providers/index.ts'
import { parseOrigins, toolClient } from './toolClient.ts'
import type { AgentEvent, ErrorCode, Message, ProviderConfig, TestResult, ToolSpec, TurnRequest } from './types.ts'

export const PORT = 8787
export const MAX_BODY_BYTES = 1_000_000
export const MAX_HISTORY_MESSAGES = 60
export const MAX_SAY_CHARS = 500
const TEST_TIMEOUT_MS = 20000
const SESSION_ID = /^[A-Za-z0-9._:-]{1,64}$/

export interface ServerOptions {
  env: (name: string) => string | undefined
  log?: (line: string) => void
}

export interface Server {
  handler: (req: Request) => Promise<Response>
  observer: Observer
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const failure = (code: ErrorCode | 'not_found', status: number) => json({ code }, status)

export function makeServer(options: ServerOptions): Server {
  const { env } = options
  const log = options.log ?? ((line: string) => console.log(line))
  const token = env('AGENT_SERVER_TOKEN')?.trim() ?? ''
  const tokenDigest = token ? digest(token) : null
  const allowedOrigins = parseOrigins(env('ALLOWED_TOOL_ORIGINS'))
  const observer = observerFromEnv(env)

  async function authorised(req: Request): Promise<boolean> {
    if (!tokenDigest) return false // no token configured: nobody gets in
    const header = req.headers.get('Authorization') ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!given) return false
    return equalBytes(await digest(given), await tokenDigest)
  }

  async function handler(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url)
    if (req.method === 'GET' && pathname === '/health') return json({ ok: true })
    if (!(await authorised(req))) return failure('unauthorised', 401)

    if (req.method === 'POST' && pathname === '/v1/turn') {
      const body = await readBody(req)
      const request = parseTurnRequest(body)
      if (!request) return failure('bad_request', 400)
      const sessionHeader = req.headers.get('X-Session-Id') ?? ''
      const sessionId = SESSION_ID.test(sessionHeader) ? sessionHeader : undefined
      return turn(request, sessionId)
    }

    if (req.method === 'POST' && pathname === '/v1/test') {
      const body = await readBody(req)
      const provider = isRecord(body) ? parseProvider(body.provider) : null
      if (!provider) return failure('bad_request', 400)
      return test(provider)
    }

    return failure('not_found', 404)
  }

  function turn(request: TurnRequest, sessionId: string | undefined): Response {
    // Both throw AgentError('bad_request'): a tool origin outside the allowlist, a provider kind not built.
    let provider, tools
    try {
      provider = makeProvider(request.provider)
      tools = toolClient(request.tools, allowedOrigins)
    } catch (error) {
      if (error instanceof AgentError) return failure(error.code, 400)
      throw error
    }

    const started = performance.now()
    const trace = observer.turn({ provider: request.provider, inputKind: request.input.kind, sessionId })
    const events = runTurn(request, { provider: trace.provider(provider), tools: trace.tools(tools) })
    const encoder = new TextEncoder()
    let last: AgentEvent | null = null
    let finished = false

    // Once per turn, however it ends (done, error, a client that hangs up): figures only, never text, key or token.
    const finish = (cancelled = false) => {
      if (finished) return
      finished = true
      try {
        trace.end()
      } finally {
        const done = last?.type === 'done' ? last : null
        log(JSON.stringify({
          turn: true,
          model: request.provider.model,
          outcome: cancelled
            ? 'cancelled'
            : done
            ? done.outcome
            : last?.type === 'error'
            ? `error:${last.code}`
            : 'none',
          tools: done ? done.toolNames : [],
          tokens: done ? done.usage : { input: 0, output: 0 },
          ms: Math.round(performance.now() - started),
        }))
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let event: AgentEvent
        try {
          const next = await events.next()
          if (next.done) {
            finish()
            controller.close()
            return
          }
          event = next.value
        } catch {
          event = { type: 'error', code: 'model_failed' } // the loop threw: should not happen, but end the stream well
        }
        last = event
        trace.event(event)
        // After `done` or `error` the loop returns, so the next pull closes the stream.
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
      },
      cancel() {
        finish(true)
        events.return(undefined).catch(() => {})
      },
    })

    return new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' },
    })
  }

  async function test(config: ProviderConfig): Promise<Response> {
    let provider
    try {
      provider = makeProvider(config)
    } catch (error) {
      if (error instanceof AgentError) return failure(error.code, 400)
      throw error
    }
    const started = performance.now()
    let result: TestResult
    try {
      const answer = await provider.complete({
        system: 'You are checking that tool calls work. Always answer by calling the get_time tool.',
        messages: [{ role: 'user', text: 'What time is it? Use the get_time tool.' }],
        tools: [GET_TIME],
        maxTokens: 100,
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      })
      const called = answer.toolCalls.some((call) => call.name === GET_TIME.name)
      result = called
        ? { ok: true, servedBy: answer.servedBy, ms: Math.round(performance.now() - started) }
        : { ok: false, code: 'no_tool_call' }
    } catch (error) {
      result = error instanceof ProviderError
        ? { ok: false, code: 'model_failed', detail: String(error.status) }
        : { ok: false, code: 'model_failed' }
    }
    log(JSON.stringify({ test: true, model: config.model, ok: result.ok, ...(!result.ok && { code: result.code }) }))
    return json(result)
  }

  return { handler, observer }
}

/** The one in-memory tool POST /v1/test offers. It is never run: the test ends at the model's first answer. */
const GET_TIME: ToolSpec = {
  name: 'get_time',
  description: 'The current time.',
  input: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'read',
  label: 'Checking the time…',
}

// ---- reading a request ----

async function readBody(req: Request): Promise<unknown> {
  try {
    const text = await req.text()
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isOptional = (value: unknown, check: (v: unknown) => boolean) => value === undefined || check(value)
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString)

export function parseProvider(value: unknown): ProviderConfig | null {
  if (!isRecord(value)) return null
  if (value.kind === 'openai') {
    if (!isText(value.baseUrl) || !isText(value.model) || !isText(value.apiKey)) return null
    if (!isOptional(value.onlyProviders, isStringList)) return null
    return value as ProviderConfig
  }
  if (value.kind === 'bedrock') {
    if (!isText(value.region) || !isText(value.model)) return null
    for (const key of ['apiKey', 'accessKeyId', 'secretAccessKey']) if (!isOptional(value[key], isString)) return null
    return value as ProviderConfig
  }
  return null
}

function isToolCall(value: unknown): boolean {
  return isRecord(value) && isText(value.id) && isText(value.name) && isRecord(value.input)
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false
  if (value.role === 'user') return isString(value.text)
  if (value.role === 'assistant') {
    return isString(value.text) &&
      isOptional(value.toolCalls, (calls) => Array.isArray(calls) && calls.every(isToolCall))
  }
  if (value.role === 'tool') {
    return isText(value.toolCallId) && isText(value.name) && isRecord(value.result) &&
      typeof value.result.ok === 'boolean'
  }
  return false
}

const LIMIT_KEYS = ['modelCalls', 'toolCalls', 'ms', 'outputTokens']

/** The body as a TurnRequest, or null for anything else. */
export function parseTurnRequest(body: unknown): TurnRequest | null {
  if (!isRecord(body)) return null
  if (!parseProvider(body.provider) || !isString(body.system)) return null
  if (!isRecord(body.tools) || !isText(body.tools.url) || !isString(body.tools.token)) return null
  if (!Array.isArray(body.history) || body.history.length > MAX_HISTORY_MESSAGES) return null
  if (!body.history.every(isMessage)) return null

  const input = body.input
  if (!isRecord(input)) return null
  if (input.kind === 'say') {
    if (!isText(input.text) || input.text.length > MAX_SAY_CHARS) return null
  } else if (input.kind === 'confirmed') {
    if (!isText(input.toolCallId) || typeof input.ok !== 'boolean' || !isString(input.message)) return null
  } else {
    return null
  }

  if (body.limits !== undefined) {
    if (!isRecord(body.limits)) return null
    for (const [key, value] of Object.entries(body.limits)) {
      if (!LIMIT_KEYS.includes(key)) return null
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
    }
  }
  return body as unknown as TurnRequest
}

// ---- the token, compared in constant time ----

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

// ---- start ----

if (import.meta.main) {
  const env = (name: string) => Deno.env.get(name)
  if (!env('AGENT_SERVER_TOKEN')?.trim()) {
    console.error('AGENT_SERVER_TOKEN is not set: the server will not start without it.')
    Deno.exit(1)
  }
  const hostname = env('AGENT_HOST')?.trim() || '127.0.0.1'
  const origins = parseOrigins(env('ALLOWED_TOOL_ORIGINS'))
  if (origins.length === 0) console.warn('ALLOWED_TOOL_ORIGINS is empty: every turn will be refused.')
  const { handler, observer } = makeServer({ env })
  console.log(`tracing to Zespan: ${observer.enabled ? 'on' : 'off'}; tool origins: ${origins.join(', ') || 'none'}`)
  Deno.serve({ port: PORT, hostname }, handler)
}
