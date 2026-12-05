// The agent server: POST /v1/turn (a turn as a stream of events), POST /v1/test (does the model call a tool?),
// GET /health, and the voice gateway (/v1/voice/*). Every route needs `Authorization: Bearer <AGENT_SERVER_TOKEN>`
// except /health and the three calls HeyKoala makes: /v1/voice/config (a call's one-time id), /v1/voice/tool/:name
// (a call's tool secret) and /v1/voice/events/:eventSecret (a call's event secret).
//
// Environment: AGENT_SERVER_TOKEN (required), ALLOWED_TOOL_ORIGINS (comma-separated), AGENT_HOST (default 127.0.0.1;
// 0.0.0.0 to be reached from Docker; the token check stays), PUBLIC_URL (the tunnel's https address; without it
// /v1/voice/start answers 503 not_set_up), ZESPAN_* (server/observe.ts; no key, no tracing).

import { AgentError } from './errors.ts'
import { runTurn } from './loop.ts'
import { observerFromEnv, type Observer } from './observe.ts'
import { makeProvider, ProviderError } from './providers/index.ts'
import { parseOrigins, toolClient } from './toolClient.ts'
import type {
  AgentEvent,
  ErrorCode,
  Message,
  ProviderConfig,
  TestResult,
  ToolSpec,
  TurnRequest,
  VoiceStartRequest,
  VoiceStartResult,
} from './types.ts'
import { buildConfig, chooseTools } from './voice/config.ts'
import { listProviders, startWebCall, VoiceError } from './voice/heykoala.ts'
import { SessionStore } from './voice/sessions.ts'
import { handleTool } from './voice/tools.ts'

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
  sweep: () => void // drops expired voice sessions; main calls it every minute
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const failure = (code: ErrorCode | 'not_found' | 'voice_failed' | 'not_set_up', status: number) =>
  json({ code }, status)
const REFUSED = { allow: false }

export function makeServer(options: ServerOptions): Server {
  const { env } = options
  const log = options.log ?? ((line: string) => console.log(line))
  const token = env('AGENT_SERVER_TOKEN')?.trim() ?? ''
  const tokenDigest = token ? digest(token) : null
  const allowedOrigins = parseOrigins(env('ALLOWED_TOOL_ORIGINS'))
  const observer = observerFromEnv(env)
  const publicUrl = (env('PUBLIC_URL')?.trim() ?? '').replace(/\/+$/, '')
  const sessions = new SessionStore()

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

    // HeyKoala's calls: each is checked by its own secret, not by the agent token.
    if (req.method === 'POST' && pathname === '/v1/voice/config') return await voiceConfig(req)
    const toolRoute = pathname.match(/^\/v1\/voice\/tool\/([a-z_]{1,40})$/)
    if (req.method === 'POST' && toolRoute) return await voiceTool(req, toolRoute[1])
    const eventRoute = pathname.match(/^\/v1\/voice\/events\/([A-Za-z0-9_-]{1,100})$/)
    if (req.method === 'POST' && eventRoute) return await voiceEvent(req, eventRoute[1])

    if (!(await authorised(req))) return failure('unauthorised', 401)

    if (req.method === 'POST' && pathname === '/v1/voice/start') return await voiceStart(await readBody(req))
    if (req.method === 'POST' && pathname === '/v1/voice/test') return await voiceTest(await readBody(req))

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

  // ---- the voice gateway ----

  /** One line per call start, tool call and call end: ids, names, milliseconds, outcomes. Nothing a person said. */
  const logVoice = (line: Record<string, unknown>) => log(JSON.stringify({ voice: true, ...line }))

  async function voiceStart(body: unknown): Promise<Response> {
    const started = performance.now()
    const done = (outcome: string, response: Response, call?: string) => {
      logVoice({ event: 'start', ...(call && { call }), outcome, ms: Math.round(performance.now() - started) })
      return response
    }
    if (!publicUrl) return done('not_set_up', failure('not_set_up', 503))
    const request = parseVoiceStart(body)
    if (!request || sessions.has(request.callId)) return done('bad_request', failure('bad_request', 400))
    const call = request.callId

    let tools, listed: ToolSpec[]
    try {
      tools = toolClient(request.tools, allowedOrigins)
      if (request.events && !allowedOrigins.includes(new URL(request.events.url).origin)) {
        throw new AgentError('bad_request', 'events origin not allowed')
      }
      listed = await tools.list()
    } catch (error) {
      if (error instanceof AgentError) {
        return done(error.code, failure(error.code, error.code === 'bad_request' ? 400 : 502), call)
      }
      throw error
    }

    // The session exists before HeyKoala is asked: its agent may ask for the config before the answer reaches us.
    const session = sessions.add({
      callId: call,
      request,
      tools,
      listed,
      specs: chooseTools(request.voice.brain, listed, request.voice.directTools),
    })
    try {
      const web = await startWebCall(
        request.heykoala,
        request.participant,
        `${publicUrl}/v1/voice/config`,
        { call },
      )
      const result: VoiceStartResult = { token: web.token, roomName: web.roomName, callId: call }
      return done('ok', json(result), call)
    } catch (error) {
      sessions.drop(session.callId)
      if (error instanceof VoiceError) return done(`voice_failed:${error.status}`, failure('voice_failed', 502), call)
      throw error
    }
  }

  async function voiceConfig(req: Request): Promise<Response> {
    try {
      const body = await readBody(req)
      const metadata = isRecord(body) ? parseMetadata(body.metadata) : null
      const session = typeof metadata?.call === 'string' ? sessions.get(metadata.call) : null
      if (!session || session.configured || !publicUrl) {
        logVoice({ event: 'config', outcome: 'refused' })
        return json(REFUSED)
      }
      session.configured = true // once: a second request for this call is refused
      session.roomName = isRecord(body) && typeof body.room_name === 'string' ? body.room_name : null
      const config = buildConfig(session, publicUrl)
      logVoice({ event: 'config', call: session.callId, outcome: 'ok' })
      return json(config)
    } catch {
      logVoice({ event: 'config', outcome: 'refused' })
      return json(REFUSED)
    }
  }

  async function voiceTool(req: Request, name: string): Promise<Response> {
    const header = req.headers.get('Authorization') ?? ''
    const session = sessions.byToolSecret(header.startsWith('Bearer ') ? header.slice(7) : '')
    if (!session) return failure('unauthorised', 401)
    const started = performance.now()
    const body = await readBody(req)
    const { answer, outcome } = await handleTool(session, name, body ?? {})
    logVoice({ event: 'tool', call: session.callId, tool: name, outcome, ms: Math.round(performance.now() - started) })
    return json(answer)
  }

  async function voiceEvent(req: Request, secret: string): Promise<Response> {
    const session = sessions.byEventSecret(secret)
    if (!session) return failure('not_found', 404)
    const event = readCallEvent(await readBody(req), Date.now() - session.startedAt)
    if (!event.ended) return json({ ok: true })

    sessions.drop(session.callId)
    let outcome = 'ended'
    const events = session.request.events
    if (events) {
      try {
        const res = await fetch(events.url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(6000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${events.token}` },
          body: JSON.stringify({ callId: session.callId, seconds: event.seconds, reason: event.reason }),
        })
        await res.body?.cancel().catch(() => {})
        outcome = res.ok ? 'ended' : `ended:forward_${res.status}`
      } catch {
        outcome = 'ended:forward_failed'
      }
    }
    logVoice({ event: 'end', call: session.callId, outcome, seconds: event.seconds })
    return json({ ok: true })
  }

  async function voiceTest(body: unknown): Promise<Response> {
    const access = isRecord(body) ? parseHeyKoala(body.heykoala) : null
    if (!access) return failure('bad_request', 400)
    try {
      const llmProviders = await listProviders(access)
      logVoice({ event: 'test', outcome: 'ok' })
      return json({ ok: true, llmProviders })
    } catch (error) {
      const status = error instanceof VoiceError ? error.status : 0
      logVoice({ event: 'test', outcome: `voice_failed:${status}` })
      return json({ ok: false, code: 'voice_failed', detail: String(status) })
    }
  }

  return { handler, observer, sweep: () => sessions.sweep() }
}

// ---- reading HeyKoala's requests ----

/** HeyKoala forwards the `metadata` we gave it; accept the object, or the same object as JSON text. */
function parseMetadata(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

const ENDED = /(^|[^a-z])end|complete|hangup|hang_up|disconnect|finish/

/**
 * A call update: whether it says the call ended, how long it lasted and why. K0 showed room_finished carries
 * call_duration_seconds (and a recording and transcript link, which are never read); a participant leaving is not the
 * end. Seconds come from call_duration_seconds, seconds, duration or call_duration; the reason from reason, status or event.
 */
export function readCallEvent(body: unknown, elapsedMs: number): { ended: boolean; seconds: number; reason: string } {
  const data = isRecord(body) ? (isRecord(body.data) ? { ...body, ...body.data } : body) : {}
  const text = (key: string) => typeof data[key] === 'string' ? (data[key] as string).toLowerCase() : ''
  const ended = ['status', 'event', 'type', 'reason'].some((key) => ENDED.test(text(key)))
  let seconds = Math.round(elapsedMs / 1000) // the gateway's own clock, when the update has no figure
  for (const key of ['call_duration_seconds', 'seconds', 'duration', 'call_duration']) {
    const n = Number(data[key])
    if (data[key] !== undefined && data[key] !== null && data[key] !== '' && Number.isFinite(n) && n >= 0) {
      seconds = Math.round(n)
      break
    }
  }
  const reason = text('reason') || text('status') || text('event') || 'ended'
  return { ended, seconds, reason: reason.slice(0, 80) }
}

function parseHeyKoala(value: unknown): { baseUrl: string; apiKey: string } | null {
  if (!isRecord(value) || !isText(value.baseUrl) || !isText(value.apiKey)) return null
  try {
    const url = new URL(value.baseUrl)
    if (url.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { baseUrl: value.baseUrl, apiKey: value.apiKey }
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isModelChoice = (value: unknown) => isRecord(value) && isText(value.provider) && isRecord(value.config)

/** The body as a VoiceStartRequest, or null. */
export function parseVoiceStart(body: unknown): VoiceStartRequest | null {
  if (!isRecord(body)) return null
  if (typeof body.callId !== 'string' || !/^[0-9a-f]{32}$/.test(body.callId)) return null
  if (!parseHeyKoala(body.heykoala)) return null
  if (body.opening !== undefined) {
    if (typeof body.opening !== 'string') return null
    const opening = body.opening.trim()
    if (opening.length > 200) return null
    body.opening = opening
  }
  const participant = body.participant
  if (!isRecord(participant) || !isText(participant.name) || !isText(participant.identity)) return null
  if (!isRecord(body.tools) || !isText(body.tools.url) || !isString(body.tools.token)) return null
  if (!isOptional(body.events, (v) => isRecord(v) && isText(v.url) && isString(v.token))) return null
  if (!isOptional(body.limits, (v) => isRecord(v) && isOptional(v.toolCalls, (n) => isNumber(n) && n > 0))) return null

  const voice = body.voice
  if (!isRecord(voice) || !['direct', 'delegate', 'hybrid'].includes(voice.brain as string)) return null
  if (!isModelChoice(voice.llm) || !isOptional(voice.stt, isModelChoice) || !isOptional(voice.tts, isModelChoice)) {
    return null
  }
  if (!isString(voice.system) || !isString(voice.firstMessage)) return null
  if (typeof voice.thinkingSound !== 'boolean' || typeof voice.backgroundSound !== 'boolean') return null
  if (!isNumber(voice.maxCallSeconds) || !isNumber(voice.maxSilenceSeconds)) return null
  if (!isOptional(voice.inactivitySeconds, isNumber) || !isOptional(voice.inactivityMessage, isString)) return null
  if (!isOptional(voice.extra, isRecord)) return null
  if (!Array.isArray(voice.directTools)) (voice as Record<string, unknown>).directTools = []
  else if (!isStringList(voice.directTools)) return null

  const deep = body.deep
  const deepOk = isRecord(deep) && parseProvider(deep.provider) !== null && isString(deep.system)
  if (voice.brain !== 'direct' && !deepOk) return null
  return body as unknown as VoiceStartRequest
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
  const { handler, observer, sweep } = makeServer({ env })
  if (!env('PUBLIC_URL')?.trim()) console.warn('PUBLIC_URL is not set: /v1/voice/start will answer not_set_up.')
  setInterval(sweep, 60_000)
  console.log(`tracing to Zespan: ${observer.enabled ? 'on' : 'off'}; tool origins: ${origins.join(', ') || 'none'}`)
  Deno.serve({ port: PORT, hostname }, handler)
}
