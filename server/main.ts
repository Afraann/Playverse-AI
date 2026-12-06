// The agent server: POST /v1/turn (a turn as a stream of events), POST /v1/test (does the model call a tool?),
// GET /health, and the voice gateway (/v1/voice/*). Every route needs `Authorization: Bearer <AGENT_SERVER_TOKEN>`
// except /health and the four calls HeyKoala makes: /v1/voice/config (a call's one-time id), /v1/voice/tool/:name
// (a call's tool secret), /v1/voice/events/:eventSecret (a call's event secret) and /v1/voice/line/:lineSecret[/:lineKey] (the
// phone line's secret, VOICE_LINE_SECRET; the app at VOICE_LINE_URL decides who may call).
//
// Environment: AGENT_SERVER_TOKEN (required), ALLOWED_TOOL_ORIGINS (comma-separated), AGENT_HOST (default 127.0.0.1;
// 0.0.0.0 to be reached from Docker; the token check stays), PUBLIC_URL (the tunnel's https address; without it
// /v1/voice/start answers 503 not_set_up), VOICE_LINE_URL and VOICE_LINE_SECRET (the phone line; unset, the
// line route answers 404), VOICE_OUTBOUND_URL (the app's queue of calls to place: polled every 15 s with the agent
// token, and in the same round for finished calls' transcripts, fetched from HeyKoala and handed to the app, never
// logged; unset, no polling), ZESPAN_* (server/observe.ts; no key, no tracing).
//
// Outbound calls (one message to one person): POST /v1/voice/outbound (agent token; places one job now),
// POST /v1/voice/outbound/config/:secret and POST /v1/voice/outbound-events/:secret (HeyKoala; each checked by its own
// secret), POST /v1/voice/line-url (agent token; the phone line's address for the app).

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
import { configureInbound, fetchTranscript, INBOUND_PROVIDERS, listProviders, placeCall, removeInbound, startWebCall, VoiceError } from './voice/heykoala.ts'
import { OutboundStore, jobCallId, parseOutboundJob } from './voice/outbound.ts'
import { type Session, SessionStore, safeEqual } from './voice/sessions.ts'
import { handleTool } from './voice/tools.ts'

export const PORT = 8787
export const MAX_BODY_BYTES = 1_000_000
export const MAX_HISTORY_MESSAGES = 60
export const MAX_SAY_CHARS = 500
const TEST_TIMEOUT_MS = 20000
const SESSION_ID = /^[A-Za-z0-9._:-]{1,64}$/
const LINE_KEY = /^[0-9a-f]{32}$/

export interface ServerOptions {
  env: (name: string) => string | undefined
  log?: (line: string) => void
  fetch?: typeof fetch // the poller's calls to the app's queue (default: the global fetch)
  pollMs?: number // how often the poller asks for due calls (default 15 s)
}

export interface Server {
  handler: (req: Request) => Promise<Response>
  observer: Observer
  sweep: () => void // drops expired voice sessions; main calls it every minute
  pollOutbound: () => Promise<void> // one round of the poller: due calls, placed, results reported
  startPolling: () => () => void // polls once now and every pollMs when VOICE_OUTBOUND_URL is set; returns its stop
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
  const outbound = new OutboundStore()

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
    const lineRoute = pathname.match(/^\/v1\/voice\/line\/([A-Za-z0-9_-]{1,200})(?:\/(.*))?$/)
    if (req.method === 'POST' && lineRoute) return await voiceLine(req, lineRoute[1], lineRoute[2])

    const outConfigRoute = pathname.match(/^\/v1\/voice\/outbound\/config\/([A-Za-z0-9_-]{1,100})$/)
    if (req.method === 'POST' && outConfigRoute) return voiceOutboundConfig(outConfigRoute[1])
    const outEventRoute = pathname.match(/^\/v1\/voice\/outbound-events\/([A-Za-z0-9_-]{1,100})$/)
    if (req.method === 'POST' && outEventRoute) return await voiceOutboundEvent(req, outEventRoute[1])

    if (!(await authorised(req))) return failure('unauthorised', 401)

    if (req.method === 'POST' && pathname === '/v1/voice/outbound') return await voiceOutbound(await readBody(req))
    if (req.method === 'POST' && pathname === '/v1/voice/line-url') return voiceLineUrl(await readBody(req))

    if (req.method === 'POST' && pathname === '/v1/voice/start') return await voiceStart(await readBody(req))
    if (req.method === 'POST' && pathname === '/v1/voice/inbound') return await voiceInbound(await readBody(req))
    if (req.method === 'POST' && pathname === '/v1/voice/test') return await voiceTest(await readBody(req))

    if (req.method === 'POST' && pathname === '/v1/turn') {
      const body = await readBody(req)
      const request = parseTurnRequest(body)
      if (!request) return failure('bad_request', 400)
      const sessionHeader = req.headers.get('X-Session-Id') ?? ''
      const sessionId = SESSION_ID.test(sessionHeader) ? sessionHeader : undefined
      const userHeader = req.headers.get('X-User-Id') ?? ''
      const userId = SESSION_ID.test(userHeader) ? userHeader : undefined
      return turn(request, sessionId, userId)
    }

    if (req.method === 'POST' && pathname === '/v1/test') {
      const body = await readBody(req)
      const provider = isRecord(body) ? parseProvider(body.provider) : null
      if (!provider) return failure('bad_request', 400)
      return test(provider)
    }

    return failure('not_found', 404)
  }

  function turn(request: TurnRequest, sessionId: string | undefined, userId?: string): Response {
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
    const trace = observer.turn({ provider: request.provider, inputKind: request.input.kind, sessionId, userId })
    const events = runTurn(request, {
      provider: trace.provider(provider),
      guardProvider: trace.guardProvider(provider),
      tools: trace.tools(tools),
    })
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
          tokens: done ? { input: done.usage.input, output: done.usage.output } : { input: 0, output: 0 },
          cost_usd: done ? done.usage.cost : null,
          guard: done ? done.guard.verdict : null,
          redacted: done ? done.redacted : 0,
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

  /** Lists the app's tools and stores the session, for a web call and a phone call alike. */
  async function openSession(
    request: VoiceStartRequest,
  ): Promise<{ session: Session } | { error: string; response: Response }> {
    let tools, listed: ToolSpec[]
    try {
      tools = toolClient(request.tools, allowedOrigins)
      if (request.events && !allowedOrigins.includes(new URL(request.events.url).origin)) {
        throw new AgentError('bad_request', 'events origin not allowed')
      }
      listed = await tools.list()
    } catch (error) {
      if (error instanceof AgentError) {
        return { error: error.code, response: failure(error.code, error.code === 'bad_request' ? 400 : 502) }
      }
      throw error
    }
    // The session exists before HeyKoala is asked: its agent may ask for the config before the answer reaches us.
    const session = sessions.add({
      callId: request.callId,
      request,
      tools,
      listed,
      specs: chooseTools(request.voice.brain, listed, request.voice.directTools),
    })
    return { session }
  }

  /** A phone call: HeyKoala asks which config the number gets; the app decides. Never logs the caller's number. */
  async function voiceLine(req: Request, secret: string, lineKey?: string): Promise<Response> {
    const lineSecret = env('VOICE_LINE_SECRET')?.trim() ?? ''
    const lineUrl = env('VOICE_LINE_URL')?.trim() ?? ''
    if (!lineSecret || !safeEqual(secret, lineSecret)) return failure('not_found', 404)
    if (lineKey !== undefined && !LINE_KEY.test(lineKey)) return failure('not_found', 404)
    const refuse = (outcome: string) => {
      logVoice({ event: 'line', outcome })
      return json(REFUSED)
    }
    if (!publicUrl || !lineUrl || !tokenDigest) return refuse('not_set_up')
    try {
      const body = await readBody(req)
      if (!isRecord(body) || !isText(body.room_name)) return refuse('bad_request')
      const roomName = body.room_name
      // HeyKoala may ask again for the same call: the same answer, and no second call record at the app.
      const kept = sessions.lineAnswer(roomName)
      if (kept) {
        logVoice({ event: 'line', outcome: 'replayed' })
        return json(kept)
      }
      // The caller's number may come as phone_number or from_number; a withheld one ("unknown") has no digits and
      // is sent as empty, so the app answers it as a member of the public.
      const caller = [body.phone_number, body.from_number].find((v) => typeof v === 'string' && /\d/.test(v))
      const res = await fetch(lineUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ roomName, phoneNumber: caller ?? '', ...(lineKey !== undefined && { lineKey }) }),
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return refuse(`app_${res.status}`)
      }
      const answer = await res.json()
      if (!isRecord(answer) || answer.allow === false) return refuse('denied')
      // The session is the app's answer; a phone call has no HeyKoala key or participant of its own to keep.
      const request = parseVoiceStart({
        ...answer,
        heykoala: { baseUrl: 'https://phone.invalid', apiKey: '-' },
        participant: { name: 'caller', identity: 'phone' },
      })
      if (!request || sessions.has(request.callId)) return refuse('bad_request')
      const opened = await openSession(request)
      if ('error' in opened) return refuse(opened.error)
      const session = opened.session
      session.configured = true
      session.roomName = roomName
      const notes: string[] = []
      const config = buildConfig(session, publicUrl, notes)
      session.config = config
      sessions.rememberLine(roomName, config)
      logVoice({ event: 'line', call: session.callId, outcome: 'ok', ...(notes.length > 0 && { notes }) })
      return json(config)
    } catch {
      return refuse('failed')
    }
  }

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

    const opened = await openSession(request)
    if ('error' in opened) return done(opened.error, opened.response, call)
    const session = opened.session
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
      const roomName = isRecord(body) && isText(body.room_name) ? body.room_name : null
      if (!session || !publicUrl) {
        logVoice({ event: 'config', outcome: 'refused' })
        return json(REFUSED)
      }
      if (session.configured) {
        // HeyKoala retrying for the same room gets the same answer, word for word; refusing it would end the call.
        // Any other request for this call (another room, or none named) is refused.
        if (session.config && roomName !== null && roomName === session.roomName) {
          logVoice({ event: 'config', call: session.callId, outcome: 'replayed' })
          return json(session.config)
        }
        logVoice({ event: 'config', call: session.callId, outcome: 'refused' })
        return json(REFUSED)
      }
      session.configured = true
      session.roomName = roomName
      const notes: string[] = []
      const config = buildConfig(session, publicUrl, notes)
      session.config = config
      logVoice({ event: 'config', call: session.callId, outcome: 'ok', ...(notes.length > 0 && { notes }) })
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
    if (!session) {
      // A repeat of an end already handled is acknowledged, so HeyKoala does not keep sending it.
      return sessions.endedRecently(secret) ? json({ ok: true, duplicate: true }) : failure('not_found', 404)
    }
    const event = readCallEvent(await readBody(req), Date.now() - session.startedAt)
    if (!event.ended) return json({ ok: true })

    sessions.end(session)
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

  /** Connects a phone number to this gateway through HeyKoala, or disconnects it. Never logs the number or secrets. */
  async function voiceInbound(body: unknown): Promise<Response> {
    const access = isRecord(body) ? parseHeyKoala(body.heykoala) : null
    const id = (v: unknown): v is string => isText(v) && v.length <= 200
    const ids = (v: unknown) => isRecord(v) && id(v.trunkId) && id(v.ruleId) ? { trunkId: v.trunkId, ruleId: v.ruleId } : null
    if (!access || !isRecord(body)) return failure('bad_request', 400)
    const connect = body.connect
    const phone = isRecord(connect) && typeof connect.phoneNumber === 'string' && /^\+\d{8,15}$/.test(connect.phoneNumber) &&
        typeof connect.provider === 'string' && INBOUND_PROVIDERS.includes(connect.provider)
      ? { phoneNumber: connect.phoneNumber, provider: connect.provider }
      : null
    const lineKey = isRecord(connect) ? connect.lineKey : undefined
    if (lineKey !== undefined && !(typeof lineKey === 'string' && LINE_KEY.test(lineKey))) return failure('bad_request', 400)
    const previous = body.previous === undefined ? undefined : ids(body.previous)
    const remove = body.remove === undefined ? undefined : ids(body.remove)
    if (previous === null || remove === null) return failure('bad_request', 400)
    if (connect !== undefined ? !phone || remove : !remove) return failure('bad_request', 400)

    const lineSecret = env('VOICE_LINE_SECRET')?.trim() ?? ''
    if (!publicUrl || !lineSecret) {
      logVoice({ event: 'inbound', outcome: 'not_set_up' })
      return json({ ok: false, code: 'not_set_up' })
    }
    try {
      if (remove) {
        await removeInbound(access, remove.trunkId, remove.ruleId)
        logVoice({ event: 'inbound', action: 'remove', outcome: 'ok' })
        return json({ ok: true })
      }
      if (previous) await removeInbound(access, previous.trunkId, previous.ruleId).catch(() => {})
      const made = await configureInbound(
        access,
        phone!.phoneNumber,
        `${publicUrl}/v1/voice/line/${lineSecret}${lineKey === undefined ? '' : `/${lineKey}`}`,
        phone!.provider,
      )
      logVoice({ event: 'inbound', action: 'connect', outcome: 'ok' })
      return json({ ok: true, ...made })
    } catch (error) {
      const status = error instanceof VoiceError ? error.status : 0
      logVoice({ event: 'inbound', outcome: `voice_failed:${status}` })
      const said = error instanceof VoiceError && error.detail ? ` ${error.detail}` : ''
      return json({ ok: false, code: 'voice_failed', detail: `${status}${said}` })
    }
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

  // ---- calls the app asks for ----

  type Placed = { ok: true; roomName: string | null } | { ok: false; code: 'bad_request' | 'not_set_up' | 'voice_failed'; detail?: string }

  /** Places one call now. Logs the call id, the outcome and the time; never the number, the message, a key or a secret. */
  async function placeOutbound(body: unknown): Promise<Placed> {
    const started = performance.now()
    const callId = jobCallId(body) ?? undefined
    const done = (outcome: string, answer: Placed): Placed => {
      logVoice({ event: 'outbound', ...(callId && { call: callId }), outcome, ms: Math.round(performance.now() - started) })
      return answer
    }
    const job = parseOutboundJob(body, allowedOrigins)
    if (!job || outbound.has(job.callId)) return done('bad_request', { ok: false, code: 'bad_request' })
    if (!publicUrl.startsWith('https://')) return done('not_set_up', { ok: false, code: 'not_set_up' })
    const call = outbound.add(job, publicUrl)
    try {
      const placed = await placeCall(job.heykoala, {
        to: job.to,
        from: job.from,
        trunkId: job.trunkId,
        webhookUrl: `${publicUrl}/v1/voice/outbound/config/${call.configSecret}`,
      })
      call.roomName = placed.roomName
      return done('ok', { ok: true, roomName: placed.roomName })
    } catch (error) {
      outbound.drop(job.callId)
      if (error instanceof VoiceError) {
        const detail = error.detail.slice(0, 300)
        return done(`failed:${error.status}`, { ok: false, code: 'voice_failed', ...(detail && { detail }) })
      }
      throw error
    }
  }

  async function voiceOutbound(body: unknown): Promise<Response> {
    const answer = await placeOutbound(body)
    if (answer.ok) return json(answer)
    return json(answer, answer.code === 'bad_request' ? 400 : answer.code === 'not_set_up' ? 503 : 502)
  }

  /** HeyKoala asks for the call's config by the secret in the path; a repeat gets the same answer. */
  function voiceOutboundConfig(secret: string): Response {
    const call = outbound.byConfigSecret(secret)
    if (!call) {
      logVoice({ event: 'outbound_config', outcome: 'refused' })
      return json(REFUSED)
    }
    logVoice({ event: 'outbound_config', call: call.job.callId, outcome: 'ok' })
    return json(call.config)
  }

  async function voiceOutboundEvent(req: Request, secret: string): Promise<Response> {
    const call = outbound.byEventSecret(secret)
    if (!call) return outbound.endedRecently(secret) ? json({ ok: true, duplicate: true }) : failure('not_found', 404)
    const event = readCallEvent(await readBody(req), Date.now() - call.startedAt)
    if (!event.ended) return json({ ok: true })
    outbound.end(call)
    let outcome = 'ended'
    const events = call.job.events
    if (events) {
      try {
        const res = await fetch(events.url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(6000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${events.token}` },
          body: JSON.stringify({ callId: call.job.callId, seconds: event.seconds, reason: event.reason }),
        })
        await res.body?.cancel().catch(() => {})
        outcome = res.ok ? 'ended' : `ended:forward_${res.status}`
      } catch {
        outcome = 'ended:forward_failed'
      }
    }
    logVoice({ event: 'outbound_end', call: call.job.callId, outcome, seconds: event.seconds })
    return json({ ok: true })
  }

  /** The organisers' line's address, for the app to show; the secret is the phone line's own. */
  function voiceLineUrl(body: unknown): Response {
    const lineSecret = env('VOICE_LINE_SECRET')?.trim() ?? ''
    if (!publicUrl || !/^[A-Za-z0-9_-]{1,200}$/.test(lineSecret)) return json({ ok: false, code: 'not_set_up' })
    const lineKey = isRecord(body) ? body.lineKey : undefined
    if (lineKey !== undefined && !(typeof lineKey === 'string' && LINE_KEY.test(lineKey))) return failure('bad_request', 400)
    return json({ ok: true, url: `${publicUrl}/v1/voice/line/${lineSecret}${lineKey === undefined ? '' : `/${lineKey}`}` })
  }

  // ---- the poller ----

  const outboundUrl = env('VOICE_OUTBOUND_URL')?.trim() ?? ''
  const appFetch = options.fetch ?? ((input: Request | URL | string, init?: RequestInit) => fetch(input, init))
  let polling = false

  async function askQueue(payload: Record<string, unknown>): Promise<unknown> {
    const res = await appFetch(outboundUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error('queue')
    }
    return await res.json()
  }

  /** One call's transcript: fetched from HeyKoala and handed to the app. Logs the call id, saved or not_ready, the time. */
  async function handTranscript(raw: unknown): Promise<void> {
    if (!isRecord(raw) || typeof raw.callId !== 'string' || !/^[0-9a-f]{32}$/.test(raw.callId)) return
    const callId = raw.callId
    const started = performance.now()
    let text: string | null = null
    const hk = isRecord(raw.heykoala) ? raw.heykoala : null
    const room = raw.roomName
    if (
      hk && typeof hk.baseUrl === 'string' && hk.baseUrl.startsWith('https://') && isText(hk.apiKey) &&
      typeof room === 'string' && /^[\w.:+-]{1,200}$/.test(room)
    ) {
      try {
        text = await fetchTranscript({ baseUrl: hk.baseUrl, apiKey: hk.apiKey }, room)
      } catch {
        text = null
      }
    }
    try {
      await askQueue({ action: 'transcript', callId, text })
    } catch { /* the app asks again later */ }
    logVoice({ event: 'transcript', call: callId, outcome: text === null ? 'not_ready' : 'saved', ms: Math.round(performance.now() - started) })
  }

  async function pollTranscripts(): Promise<void> {
    let calls: unknown[] = []
    try {
      const answer = await askQueue({ action: 'transcripts' })
      if (isRecord(answer) && Array.isArray(answer.calls)) calls = answer.calls.slice(0, 5)
    } catch {
      return
    }
    for (const raw of calls) await handTranscript(raw)
  }

  async function pollOutbound(): Promise<void> {
    if (!outboundUrl || !token || polling) return
    polling = true
    try {
      try {
        await pollCalls()
      } catch { /* the transcripts step does not depend on it */ }
      try {
        await pollTranscripts()
      } catch { /* nor the calls step on this */ }
    } finally {
      polling = false
    }
  }

  async function pollCalls(): Promise<void> {
    {
      let due: unknown[] = []
      try {
        const answer = await askQueue({ action: 'due' })
        if (isRecord(answer) && Array.isArray(answer.calls)) due = answer.calls.slice(0, 3)
      } catch {
        return
      }
      for (const raw of due) {
        let placed: Placed
        try {
          placed = await placeOutbound(raw)
        } catch {
          placed = { ok: false, code: 'voice_failed' }
        }
        const callId = jobCallId(raw)
        if (!callId) continue
        const result: Record<string, unknown> = { action: 'result', callId, ok: placed.ok }
        if (placed.ok) {
          if (placed.roomName) result.roomName = placed.roomName
        } else {
          result.error = (placed.detail || placed.code).slice(0, 300)
        }
        try {
          await askQueue(result)
        } catch { /* the app asks again when the call is still due */ }
      }
    }
  }

  function startPolling(): () => void {
    if (!outboundUrl) return () => {}
    void pollOutbound()
    const timer = setInterval(() => void pollOutbound(), options.pollMs ?? 15000)
    return () => clearInterval(timer)
  }

  return {
    handler,
    observer,
    sweep: () => {
      sessions.sweep()
      outbound.sweep()
    },
    pollOutbound,
    startPolling,
  }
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
/** Events that end a call: the room closing, or a call that never connected. */
const END_EVENTS = ['room_finished', 'busy', 'no_answer']
/** Events that never end one, whatever their name contains: egress_ended (the recording) comes before room_finished. */
const NOT_END_EVENTS = /^(room_started|participant_joined|participant_left|egress_)/

/**
 * A call update: whether it says the call ended, how long it lasted and why. K0 showed room_finished carries
 * call_duration_seconds (and a recording and transcript link, which are never read); a participant leaving, and the
 * recording finishing (egress_ended), are not the end. An update with no event name is read by its words (an older
 * shape). Seconds come from the first of call_duration_seconds, duration_seconds, room_duration_seconds, duration,
 * seconds and call_duration that holds a number; the reason from reason, status or event.
 */
export function readCallEvent(body: unknown, elapsedMs: number): { ended: boolean; seconds: number; reason: string } {
  const data = isRecord(body) ? (isRecord(body.data) ? { ...body, ...body.data } : body) : {}
  const text = (key: string) => typeof data[key] === 'string' ? (data[key] as string).toLowerCase() : ''
  const name = text('event') || text('type')
  const ended = END_EVENTS.includes(name) ||
    (!NOT_END_EVENTS.test(name) && ['status', 'event', 'type', 'reason'].some((key) => ENDED.test(text(key))))
  let seconds = Math.round(elapsedMs / 1000) // the gateway's own clock, when the update has no figure
  for (
    const key of [
      'call_duration_seconds',
      'duration_seconds',
      'room_duration_seconds',
      'duration',
      'seconds',
      'call_duration',
    ]
  ) {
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
  if (body.stream !== undefined && typeof body.stream !== 'boolean') return null
  if (body.redact !== undefined && typeof body.redact !== 'boolean') return null
  if (body.guard !== undefined) {
    const guard = body.guard
    if (!isRecord(guard) || !isText(guard.model) || guard.model.length > 300) return null
    const replies = guard.replies
    if (!isRecord(replies)) return null
    for (const key of ['off_topic', 'abuse', 'override']) {
      const reply = replies[key]
      if (!isText(reply) || reply.length > 300) return null
    }
    if (replies.pressure !== undefined && (!isText(replies.pressure) || replies.pressure.length > 300)) return null
    if (guard.context !== undefined && (!Number.isInteger(guard.context) || (guard.context as number) < 0 || (guard.context as number) > 10)) return null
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
  const { handler, observer, sweep, startPolling } = makeServer({ env })
  if (!env('PUBLIC_URL')?.trim()) console.warn('PUBLIC_URL is not set: /v1/voice/start will answer not_set_up.')
  setInterval(sweep, 60_000)
  startPolling()
  console.log(`tracing to Zespan: ${observer.enabled ? 'on' : 'off'}; tool origins: ${origins.join(', ') || 'none'}`)
  // AGENT_PORT lets a second server run beside the first; anything that is not a port falls back to PORT.
  const asked = Number(env('AGENT_PORT'))
  const port = Number.isInteger(asked) && asked > 0 && asked < 65536 ? asked : PORT
  Deno.serve({ port, hostname }, handler)
}
