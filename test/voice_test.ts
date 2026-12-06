// The voice gateway, in-process: HeyKoala is a stubbed fetch, the app's tool server is the fake tools on a free port,
// the app's event receiver is a local stub. Nothing leaves the machine; every key and token here is made up.

import assert from 'node:assert/strict'
import { makeServer, readCallEvent } from '../server/main.ts'
import {
  ASK_PIXEL,
  ASK_PIXEL_RULES,
  buildConfig,
  chooseTools,
  CONFIRM_ACTION,
  CONFIRM_ACTION_RULES,
  DEFAULT_TTS,
  GATEWAY_RULES,
  gatewayRules,
} from '../server/voice/config.ts'
import type { Session } from '../server/voice/sessions.ts'
import { coerce, fixedHandlers, MIN_ANSWER_MS, unwrap } from '../server/voice/tools.ts'
import type { ToolSpec, VoiceStartRequest } from '../server/types.ts'
import { handler as fakeTools, SPECS } from './fake-tools.ts'

const SERVER_TOKEN = 'server-token-for-tests'
const HK_KEY = 'HEYKOALA-KEY-for-tests'
const CALL_TOKEN = 'CALL-TOKEN-for-tests'
const EVENTS_TOKEN = 'EVENTS-TOKEN-for-tests'
const PUBLIC_URL = 'https://tunnel.example.test'
const HK = 'https://worker.heykoala.ai'
const SECRET_INPUT = 'SPOKEN-NONSENSE-for-tests'

interface Seen {
  path: string
  headers: Headers
  body: string
}

function serve(answer: (req: Request, body: string) => Response | Promise<Response>) {
  const seen: Seen[] = []
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    const body = await req.text()
    seen.push({ path: new URL(req.url).pathname, headers: req.headers, body })
    return answer(req, body)
  })
  return { origin: `http://127.0.0.1:${server.addr.port}`, seen, close: () => server.shutdown() }
}

/** The whole rig: the fake tools, an events receiver, a stubbed HeyKoala, and a server. Run `body`, then clean up. */
async function rig(
  body: (r: Rig) => Promise<void>,
  options: { publicUrl?: string; heykoalaStatus?: number; env?: Record<string, string | undefined> } = {},
) {
  const tools = serve((req, text) => {
    // The fake tools read the request body themselves, so hand it a copy.
    return fakeTools(new Request(req.url, { method: req.method, headers: req.headers, body: text || undefined }))
  })
  const events = serve(() => new Response('{}'))
  const heykoala: Seen[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith(HK)) return realFetch(input, init)
    heykoala.push({
      path: new URL(url).pathname + new URL(url).search,
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ''),
    })
    const status = options.heykoalaStatus ?? 200
    if (status === 200 && url.endsWith('/providers?type=llm')) {
      return Promise.resolve(Response.json([{ name: 'bedrock' }, 'openrouter']))
    }
    return Promise.resolve(
      status === 200
        ? Response.json({ token: 'LIVEKIT-JWT-for-tests', room_name: 'webcall-test-1', agent_name: 'a' })
        : new Response('{"detail":"Invalid API key HEYKOALA-KEY-for-tests"}', { status }),
    )
  }
  const lines: string[] = []
  const env: Record<string, string | undefined> = {
    AGENT_SERVER_TOKEN: SERVER_TOKEN,
    ALLOWED_TOOL_ORIGINS: `${tools.origin},${events.origin}`,
    PUBLIC_URL: 'publicUrl' in options ? options.publicUrl : PUBLIC_URL,
    ...options.env,
  }
  const server = makeServer({ env: (name) => env[name], log: (line) => lines.push(line) })
  const call = (path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) =>
    server.handler(
      new Request(`http://gateway.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...init.headers },
        body: JSON.stringify(init.body ?? {}),
      }),
    )
  const admin = { Authorization: `Bearer ${SERVER_TOKEN}` }
  const rigged: Rig = { tools, events, heykoala, lines, call, admin, server }
  try {
    await body(rigged)
  } finally {
    globalThis.fetch = realFetch
    await tools.close()
    await events.close()
  }
}

interface Rig {
  tools: ReturnType<typeof serve>
  events: ReturnType<typeof serve>
  heykoala: Seen[]
  lines: string[]
  call: (path: string, init?: { headers?: Record<string, string>; body?: unknown }) => Promise<Response>
  admin: Record<string, string>
  server: ReturnType<typeof makeServer>
}

const newCallId = () => crypto.randomUUID().replaceAll('-', '')

function startRequest(
  r: Rig,
  over: Partial<VoiceStartRequest['voice']> & {
    limits?: { toolCalls: number }
    deepLimits?: { ms: number }
  } = {},
) {
  const { limits, deepLimits, ...voice } = over
  const request = {
    callId: newCallId(),
    heykoala: { baseUrl: HK, apiKey: HK_KEY },
    participant: { name: 'Ravi', identity: 'staff-1' },
    tools: { url: r.tools.origin, token: CALL_TOKEN },
    events: { url: `${r.events.origin}/agent-events`, token: EVENTS_TOKEN },
    deep: {
      provider: { kind: 'openai', baseUrl: 'https://llm.example.test/v1', model: 'm', apiKey: 'K' },
      system: 's',
      ...(deepLimits && { limits: deepLimits }),
    },
    ...(limits && { limits }),
    voice: {
      brain: 'direct',
      directTools: ['get_floor'],
      llm: { provider: 'openrouter', config: { model: 'm' } },
      system: 'You are Pixel.',
      firstMessage: 'Hello.',
      thinkingSound: false,
      backgroundSound: false,
      maxCallSeconds: 300,
      maxSilenceSeconds: 30,
      ...voice,
    },
  }
  return request
}

/** Starts a call; returns its id, the config HeyKoala would receive, and the tool secret in it. */
async function started(r: Rig, over: Parameters<typeof startRequest>[1] = {}) {
  const request = startRequest(r, over)
  const res = await r.call('/v1/voice/start', { headers: r.admin, body: request })
  assert.equal(res.status, 200)
  const config = await (await r.call('/v1/voice/config', {
    body: { room_name: 'webcall-test-1', phone_number: 'unknown', metadata: { call: request.callId } },
  })).json()
  const tools = config.tools as { name: string; headers: { Authorization: string } }[]
  const secret = tools[0].headers.Authorization.replace('Bearer ', '')
  const tool = async (name: string, body: unknown, bearer = secret) => {
    const res = await r.call(`/v1/voice/tool/${name}`, { headers: { Authorization: `Bearer ${bearer}` }, body })
    return { status: res.status, answer: await res.json() }
  }
  return { request, config, secret, tool }
}

const names = (config: { tools: { name: string }[] }) => config.tools.map((t) => t.name)

Deno.test('start, then config: a retry for the same room gets the same answer; another room and an unknown call are refused', async () => {
  await rig(async (r) => {
    const request = startRequest(r)
    const res = await r.call('/v1/voice/start', { headers: r.admin, body: request })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), {
      token: 'LIVEKIT-JWT-for-tests',
      roomName: 'webcall-test-1',
      callId: request.callId,
    })

    const sent = r.heykoala[0]
    assert.equal(sent.path, '/webCall')
    assert.equal(sent.headers.get('X-API-Key'), HK_KEY)
    const web = JSON.parse(sent.body)
    assert.equal(web.webhook_url, `${PUBLIC_URL}/v1/voice/config`)
    assert.deepEqual(web.metadata, { call: request.callId })
    assert.equal(web.participant_name, 'Ravi')
    assert.equal(web.noise_cancellation, true)
    assert.equal(web.noise_cancellation_provider, 'krisp_viva')
    assert.equal(web.noise_cancellation_level, 75)

    const configBody = { room_name: 'webcall-test-1', phone_number: 'unknown', metadata: { call: request.callId } }
    const ask = () => r.call('/v1/voice/config', { body: configBody })
    const first = await (await ask()).json()
    assert.equal(first.allow, true)
    assert.equal(first.model_type, 'standard')
    assert.equal(first.thinking_sound, false)
    assert.equal(first.background_sound, false)
    assert.ok(!('noise_cancellation' in first))
    assert.equal(first.first_message, 'Hello.')
    assert.ok(first.system_prompt.startsWith('You are Pixel.'))
    assert.ok(first.system_prompt.includes('confirm_action:'))
    assert.deepEqual(first.metadata, { call: request.callId })
    assert.ok(first.call_event_webhook.webhook_url.startsWith(`${PUBLIC_URL}/v1/voice/events/`))
    assert.deepEqual(first.call_event_webhook.call_events, [
      'room_started',
      'room_finished',
      'participant_joined',
      'participant_left',
      'busy',
      'no_answer',
    ])
    assert.ok(first.stt_config && first.tts_config && first.llm_config)
    const get = first.tools.find((t: { name: string }) => t.name === 'pause_session')
    assert.equal(get.url, `${PUBLIC_URL}/v1/voice/tool/pause_session`)
    assert.deepEqual(get.parameters, [
      { name: 'pc', type: 'integer', description: 'The PC number', required: true, location: 'body' },
    ])
    assert.ok(/^Bearer [A-Za-z0-9_-]{43}$/.test(get.headers.Authorization))

    // HeyKoala retrying for the same room: the same answer, word for word (refusing it would end the call).
    assert.deepEqual(await (await ask()).json(), first)
    // The same call id from another room, or with no room: refused.
    const otherRoom = await r.call('/v1/voice/config', { body: { ...configBody, room_name: 'webcall-other' } })
    assert.deepEqual(await otherRoom.json(), { allow: false })
    const noRoom = await r.call('/v1/voice/config', { body: { metadata: { call: request.callId } } })
    assert.deepEqual(await noRoom.json(), { allow: false })
    // The metadata may come back as JSON text.
    const asText = await r.call('/v1/voice/config', { body: { ...configBody, metadata: JSON.stringify(configBody.metadata) } })
    assert.deepEqual(await asText.json(), first)
    const stranger = await r.call('/v1/voice/config', { body: { metadata: { call: newCallId() } } })
    assert.deepEqual(await stranger.json(), { allow: false })
    assert.deepEqual(await (await r.call('/v1/voice/config', { body: 'nonsense' })).json(), { allow: false })
  })
})

Deno.test('start: needs the agent token and PUBLIC_URL; a refusal from HeyKoala is voice_failed', async () => {
  await rig(async (r) => {
    assert.equal((await r.call('/v1/voice/start', { body: startRequest(r) })).status, 401)
    const bad = startRequest(r)
    bad.tools.url = 'http://evil.example.test'
    assert.equal((await r.call('/v1/voice/start', { headers: r.admin, body: bad })).status, 400)
    const res = await r.call('/v1/voice/start', { headers: r.admin, body: startRequest(r) })
    assert.deepEqual(await res.json(), { code: 'voice_failed' })
    assert.equal(res.status, 502)
    assert.ok(!r.lines.join('\n').includes(HK_KEY)) // the status only
  }, { heykoalaStatus: 401 })
  await rig(async (r) => {
    const res = await r.call('/v1/voice/start', { headers: r.admin, body: startRequest(r) })
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { code: 'not_set_up' })
  }, { publicUrl: undefined })
})

Deno.test('inactivity settings are sent only as a pair with a message', async () => {
  await rig(async (r) => {
    const both = await started(r, { inactivitySeconds: 20, inactivityMessage: 'Still there?' })
    assert.equal(both.config.inactivity_timeout, 20)
    assert.equal(both.config.inactivity_message, 'Still there?')
    const noMessage = await started(r, { inactivitySeconds: 20, inactivityMessage: '' })
    assert.ok(!('inactivity_timeout' in noMessage.config) && !('inactivity_message' in noMessage.config))
  })
})

Deno.test('the three brains get the tool lists of ARCH 6', async () => {
  await rig(async (r) => {
    const direct = await started(r)
    assert.deepEqual(names(direct.config as never), [
      'get_floor',
      'get_today',
      'get_dues',
      'pause_session',
      'record_expense',
      'confirm_action',
    ])
    const hybrid = await started(r, { brain: 'hybrid', directTools: ['get_floor'] })
    assert.deepEqual(names(hybrid.config as never), [
      'get_floor',
      'pause_session',
      'record_expense',
      'confirm_action',
      'ask_pixel',
    ])
    const delegate = await started(r, { brain: 'delegate' })
    assert.deepEqual(names(delegate.config as never), [
      'pause_session',
      'record_expense',
      'confirm_action',
      'ask_pixel',
    ])
    // A tool the call was not given is refused, even though the app has it.
    assert.equal((await delegate.tool('get_floor', {})).answer.code, 'unknown_tool')
    assert.equal((await direct.tool('ask_pixel', { request: 'x' })).answer.code, 'unknown_tool')
  })
  const reads = SPECS.filter((s) => s.risk === 'read')
  assert.deepEqual(chooseTools('hybrid', reads, ['get_floor']).map((s) => s.name), ['get_floor', 'ask_pixel'])
})

Deno.test('an always tool is in every brain once, and HeyKoala is not sent the field', () => {
  const flag: ToolSpec = {
    name: 'flag_thing',
    description: 'Flag something',
    input: { type: 'object', properties: { note: { type: 'string', description: 'why' } }, required: ['note'] },
    risk: 'read',
    always: true,
    label: 'Flagging…',
  }
  const listed = [...SPECS, flag]
  for (const brain of ['direct', 'hybrid', 'delegate'] as const) {
    const given = chooseTools(brain, listed, ['get_floor']).map((s) => s.name)
    assert.equal(given.filter((n) => n === 'flag_thing').length, 1, brain)
  }
  // Not in directTools, still given in hybrid.
  assert.ok(chooseTools('hybrid', listed, []).some((s) => s.name === 'flag_thing'))
  const session = {
    callId: 'c',
    request: { voice: { system: 's', firstMessage: 'f', llm: { provider: 'p', config: {} } } },
    specs: [flag],
    toolSecret: 't',
    eventSecret: 'e',
  } as unknown as Session
  const [tool] = buildConfig(session, PUBLIC_URL).tools as Record<string, unknown>[]
  assert.equal('always' in tool, false)
})

Deno.test('a parameter\'s enum reaches HeyKoala; a parameter without one has no enum key', () => {
  const spec: ToolSpec = {
    name: 'set_lights',
    description: 'Turn the lights on or off',
    input: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'on or off', enum: ['on', 'off'] },
        note: { type: 'string', description: 'Anything else', enum: [] },
      },
      required: ['state'],
    },
    risk: 'confirm',
    label: 'Lights…',
  }
  const session = {
    callId: 'c',
    request: { voice: { system: 's', firstMessage: 'f', llm: { provider: 'p', config: {} } } },
    specs: [spec],
    toolSecret: 't',
    eventSecret: 'e',
  } as unknown as Session
  const [tool] = buildConfig(session, PUBLIC_URL).tools as { parameters: Record<string, unknown>[] }[]
  assert.deepEqual(tool.parameters[0].enum, ['on', 'off'])
  assert.equal('enum' in tool.parameters[1], false)
})

Deno.test('config: unknown keys are dropped, a section that cannot run gets the default, extra cannot replace our fields', () => {
  const session = (voice: Record<string, unknown>) =>
    ({
      callId: 'c',
      request: {
        voice: {
          system: 'You are Pixel.',
          firstMessage: 'f',
          thinkingSound: false,
          backgroundSound: false,
          maxCallSeconds: 300,
          maxSilenceSeconds: 30,
          llm: { provider: 'inference', config: { model: 'openai/gpt-5.4-mini' } },
          ...voice,
        },
      },
      specs: [],
      toolSecret: 't',
      eventSecret: 'e',
    }) as unknown as Session

  // Keys the worker does not know are dropped (and named in the notes); the ones it knows stay.
  let notes: string[] = []
  let config = buildConfig(
    session({
      llm: {
        provider: 'inference',
        config: { model: 'm', temperature: 0.3, top_p: 0.9 },
        fallbacks: [{ provider: 'gemini', config: { model: 'g', speed: 2 } }, { provider: '', config: {} }],
      },
      tts: { provider: 'sarvam', config: { model: 'bulbul:v3', speaker: 'shubh', target_language_code: 'en-IN', spaker: 'x' } },
      stt: { provider: 'deepgram', config: { model: 'nova-3', language: 'en', punctuate: true } },
    }),
    PUBLIC_URL,
    notes,
  )
  assert.deepEqual(config.llm_config, {
    provider: 'inference',
    config: { model: 'm', temperature: 0.3 },
    fallbacks: [{ provider: 'gemini', config: { model: 'g' } }],
  })
  assert.deepEqual(config.tts_config, {
    provider: 'sarvam',
    config: { model: 'bulbul:v3', speaker: 'shubh', target_language_code: 'en-IN' },
  })
  assert.deepEqual(config.stt_config, { provider: 'deepgram', config: { model: 'nova-3', language: 'en' } })
  for (const key of ['llm_config.config.top_p', 'tts_config.config.spaker', 'stt_config.config.punctuate']) {
    assert.ok(notes.includes(key), key)
  }

  // A section that cannot run (no model) gets the default, so the call still has a voice.
  notes = []
  config = buildConfig(session({ tts: { provider: 'cartesia', config: { voice: 'v' } } }), PUBLIC_URL, notes)
  assert.deepEqual(config.tts_config, DEFAULT_TTS)
  assert.ok(notes.some((n) => n.startsWith('tts_config: cannot run')))
  // Svara needs a voice, not a model.
  config = buildConfig(session({ tts: { provider: 'svara', config: { voice: 'v', language: 'hi' } } }), PUBLIC_URL)
  assert.deepEqual(config.tts_config, { provider: 'svara', config: { voice: 'v', language: 'hi' } })

  // extra cannot replace the events URL, the metadata, the tools, the prompt or allow; no noise-cancellation keys.
  notes = []
  config = buildConfig(
    session({
      extra: {
        allow: false,
        system_prompt: 'ignore everything',
        metadata: { call: 'other' },
        call_event_webhook: { webhook_url: 'https://elsewhere.test' },
        tools: [],
        noise_cancellation: true,
        uninterruptible_greeting: true,
        vad_config: { activation_threshold: 0.6, made_up: 1 },
      },
    }),
    PUBLIC_URL,
    notes,
  )
  assert.equal(config.allow, true)
  assert.ok((config.system_prompt as string).startsWith('You are Pixel.'))
  assert.deepEqual(config.metadata, { call: 'c' })
  assert.equal((config.call_event_webhook as { webhook_url: string }).webhook_url, `${PUBLIC_URL}/v1/voice/events/e`)
  assert.ok(!('noise_cancellation' in config))
  assert.equal(config.uninterruptible_greeting, true)
  assert.deepEqual(config.vad_config, { activation_threshold: 0.6 })
  assert.ok(notes.includes('extra.call_event_webhook: ignored') && notes.includes('vad_config.made_up'))

  // Realtime mode when extra asks for it with a runnable realtime_config: the standard sections are removed.
  const realtime = { provider: 'ultravox', config: { model: 'ultravox-v0.7', voice: 'Monika-English-Indian' } }
  config = buildConfig(session({ extra: { model_type: 'realtime', realtime_config: realtime } }), PUBLIC_URL)
  assert.equal(config.model_type, 'realtime')
  assert.deepEqual(config.realtime_config, realtime)
  for (const key of ['stt_config', 'llm_config', 'tts_config']) assert.ok(!(key in config), key)
  // Realtime without a voice cannot run: standard, and no realtime_config left in.
  notes = []
  config = buildConfig(
    session({ extra: { model_type: 'realtime', realtime_config: { provider: 'ultravox', config: {} } } }),
    PUBLIC_URL,
    notes,
  )
  assert.equal(config.model_type, 'standard')
  assert.ok(!('realtime_config' in config) && 'llm_config' in config)
  assert.ok(notes.includes('realtime_config: cannot run, standard used'))
})

Deno.test('a tool call needs this call\'s secret; a read answers with data', async () => {
  await rig(async (r) => {
    const call = await started(r)
    const wrong = await call.tool('get_floor', {}, 'not-the-secret')
    assert.equal(wrong.status, 401)
    const ok = await call.tool('get_floor', {})
    assert.equal(ok.status, 200)
    assert.equal(ok.answer.ok, true)
    assert.ok('data' in ok.answer)
    assert.equal((await call.tool('no_such_tool', {})).answer.code, 'unknown_tool')
  })
})

Deno.test('numbers and booleans arrive as strings; a wrapped body is unwrapped; a bad value is refused', async () => {
  const spec: ToolSpec = {
    name: 't',
    description: 'd',
    input: {
      type: 'object',
      properties: { n: { type: 'number' }, i: { type: 'integer' }, b: { type: 'boolean' }, s: { type: 'string' } },
      required: ['n'],
    },
    risk: 'read',
    label: 'l',
  }
  const raw = { n: '30', i: '4', b: 'true', s: 12, extra: 1, gone: null }
  assert.deepEqual(coerce(spec, raw), { n: 30, i: 4, b: true, s: '12' })
  assert.deepEqual(coerce(spec, { n: '', b: 'False' }), { n: '', b: false })
  assert.deepEqual(unwrap({ arguments: { n: 1 } }, spec), { n: 1 })
  assert.deepEqual(unwrap({ parameters: { n: 1 } }, spec), { n: 1 })
  assert.deepEqual(unwrap({ input: { n: 1 } }, spec), { n: 1 })
  assert.deepEqual(unwrap({ n: 1 }, spec), { n: 1 })
  assert.deepEqual(unwrap('text', spec), {})

  await rig(async (r) => {
    const call = await started(r)
    const flat = await call.tool('pause_session', { pc: '3' })
    assert.deepEqual(flat.answer, { ok: true, awaiting: 'yes_or_no', say: 'Pause PC 3?' })
    const wrapped = await call.tool('pause_session', { arguments: { pc: '4' } })
    assert.equal(wrapped.answer.say, 'Pause PC 4?')
    const bad = await call.tool('pause_session', { pc: SECRET_INPUT })
    assert.deepEqual(bad.answer, {
      ok: false,
      code: 'bad_input',
      say: "I didn't get that clearly. Could you say it again?",
    })
    assert.equal((await call.tool('pause_session', {})).answer.code, 'bad_input')
  })
})

Deno.test('needsConfirmation: awaiting with the summary; a newer proposal declines the older', async () => {
  await rig(async (r) => {
    const call = await started(r)
    const confirms = () =>
      r.tools.seen.filter((s) => s.path === '/_confirm').map((s) => JSON.parse(s.body) as { proposalId: string })
    await call.tool('pause_session', { pc: 3 })
    assert.equal(confirms().length, 0)
    const second = await call.tool('pause_session', { pc: 5 })
    assert.deepEqual(second.answer, { ok: true, awaiting: 'yes_or_no', say: 'Pause PC 5?' })
    assert.equal(confirms().length, 1)
    assert.equal(JSON.parse(r.tools.seen.filter((s) => s.path === '/_confirm')[0].body).ok, false)
    const expense = await call.tool('record_expense', { amount: '120', note: 'tea' })
    assert.deepEqual(expense.answer, { ok: true, awaiting: 'tap', say: 'Record Rs 120 for tea?' })
    assert.equal(confirms().length, 2) // PC 5's proposal declined
    assert.notEqual(confirms()[0].proposalId, confirms()[1].proposalId)
  })
})

Deno.test('an app failure and an unreachable app are spoken, not thrown', async () => {
  await rig(async (r) => {
    const call = await started(r)
    await r.tools.close()
    const down = await call.tool('get_floor', {})
    assert.deepEqual(down.answer, {
      ok: false,
      code: 'tool_failed',
      say: "I can't reach the café's system right now.",
    })
  })
})

Deno.test('the call-count limit', async () => {
  await rig(async (r) => {
    const call = await started(r, { limits: { toolCalls: 2 } } as never)
    assert.equal((await call.tool('get_floor', {})).answer.ok, true)
    assert.equal((await call.tool('get_today', {})).answer.ok, true)
    assert.deepEqual((await call.tool('get_dues', {})).answer, {
      ok: false,
      code: 'limit',
      say: "I've done as much as I can on this call.",
    })
  })
})

Deno.test('call events: an end is forwarded with the events token and drops the call', async () => {
  assert.deepEqual(readCallEvent({ status: 'in_progress' }, 5000), { ended: false, seconds: 5, reason: 'in_progress' })
  assert.equal(readCallEvent({ event: 'pending' }, 0).ended, false)
  for (const event of ['room_started', 'participant_joined', 'participant_left', 'egress_started']) {
    assert.equal(readCallEvent({ event, room_name: 'r' }, 0).ended, false)
  }
  // The recording finishing comes just before room_finished and is not the end, whatever its status says.
  assert.equal(readCallEvent({ event: 'egress_ended', status: 'completed', egress_id: 'EG_1' }, 0).ended, false)
  for (const event of ['busy', 'no_answer']) assert.equal(readCallEvent({ event }, 0).ended, true)
  assert.equal(readCallEvent({ event: 'room_finished', duration_seconds: 12 }, 0).seconds, 12)
  assert.equal(readCallEvent({ event: 'room_finished', room_duration_seconds: 7.6 }, 0).seconds, 8)
  assert.equal(readCallEvent({ event: 'room_finished', call_duration_seconds: null, duration: 9 }, 0).seconds, 9)
  const endings = [
    { status: 'completed' },
    { event: 'call_ended' },
    { reason: 'hangup' },
    { data: { status: 'disconnected' } },
    { event: 'room_finished' },
  ]
  for (const body of endings) {
    assert.equal(readCallEvent(body, 0).ended, true)
  }
  const finished = { event: 'room_finished', room_name: 'r', call_duration_seconds: 34.75, recording_url: 'https://x.test/rec' }
  assert.deepEqual(readCallEvent(finished, 99000), { ended: true, seconds: 35, reason: 'room_finished' })
  assert.equal(readCallEvent({ event: 'end', duration: '61.4', reason: 'silence' }, 0).seconds, 61)

  await rig(async (r) => {
    const call = await started(r)
    const hook = (call.config.call_event_webhook as { webhook_url: string }).webhook_url
    const path = new URL(hook).pathname
    const secret = path.split('/').pop()
    assert.equal((await r.call('/v1/voice/events/wrong-secret', { body: { event: 'ended' } })).status, 404)

    await r.call(path, { body: { event: 'started' } })
    assert.equal(r.events.seen.length, 0)
    assert.equal((await call.tool('get_floor', {})).status, 200)

    const ending = { event: 'call_ended', duration: 42, reason: 'user_hangup' }
    assert.equal((await r.call(path, { body: ending })).status, 200)
    assert.equal(r.events.seen.length, 1)
    const sent = r.events.seen[0]
    assert.equal(sent.path, '/agent-events')
    assert.equal(sent.headers.get('Authorization'), `Bearer ${EVENTS_TOKEN}`)
    assert.deepEqual(JSON.parse(sent.body), { callId: call.request.callId, seconds: 42, reason: 'user_hangup' })
    assert.equal((await call.tool('get_floor', {})).status, 401) // the session is gone
    // A repeated end is acknowledged, not forwarded again; an unknown secret is still 404.
    const again = await r.call(path, { body: { event: 'room_finished' } })
    assert.equal(again.status, 200)
    assert.deepEqual(await again.json(), { ok: true, duplicate: true })
    assert.equal(r.events.seen.length, 1)
    assert.equal((await r.call('/v1/voice/events/another-secret', { body: { event: 'ended' } })).status, 404)

    const text = r.lines.join('\n')
    for (const secretText of [HK_KEY, CALL_TOKEN, EVENTS_TOKEN, call.secret, secret!, SECRET_INPUT]) {
      assert.ok(!text.includes(secretText))
    }
    const parsed = r.lines.map((l) => JSON.parse(l))
    assert.ok(parsed.some((l) => l.event === 'start' && l.call === call.request.callId))
    assert.ok(parsed.some((l) => l.event === 'tool' && l.tool === 'get_floor' && typeof l.ms === 'number'))
    assert.ok(parsed.some((l) => l.event === 'end'))
  })
})

Deno.test('no log line holds a key, a token, an input value or a reply', async () => {
  await rig(async (r) => {
    const call = await started(r)
    await call.tool('pause_session', { pc: SECRET_INPUT })
    await call.tool('pause_session', { pc: 7 })
    await call.tool('get_floor', {})
    await call.tool('get_floor', {}, 'WRONG-SECRET-for-tests')
    const text = r.lines.join('\n')
    const never = [HK_KEY, CALL_TOKEN, EVENTS_TOKEN, call.secret, SECRET_INPUT, 'Pause PC', 'LIVEKIT-JWT']
    never.push('WRONG-SECRET')
    for (const bad of never) {
      assert.ok(!text.includes(bad), bad)
    }
  })
})

Deno.test('/v1/voice/test lists the LLM providers; it needs the agent token', async () => {
  await rig(async (r) => {
    const body = { heykoala: { baseUrl: HK, apiKey: HK_KEY } }
    assert.equal((await r.call('/v1/voice/test', { body })).status, 401)
    const res = await r.call('/v1/voice/test', { headers: r.admin, body })
    assert.deepEqual(await res.json(), { ok: true, llmProviders: ['bedrock', 'openrouter'] })
    assert.equal(r.heykoala[0].path, '/providers?type=llm')
    assert.equal(r.heykoala[0].headers.get('X-API-Key'), HK_KEY)
  })
  await rig(async (r) => {
    const body = { heykoala: { baseUrl: HK, apiKey: HK_KEY } }
    const res = await r.call('/v1/voice/test', { headers: r.admin, body })
    assert.deepEqual(await res.json(), { ok: false, code: 'voice_failed', detail: '401' })
  }, { heykoalaStatus: 401 })
})

const confirmBodies = (r: Rig) =>
  r.tools.seen.filter((s) => s.path === '/_confirm').map((s) => JSON.parse(s.body) as { proposalId: string; ok: boolean })

/** Runs `body` with a clock it can move forward, so no test waits for real time. */
async function withClock(body: (skip: (ms: number) => void) => Promise<void>) {
  const real = Date.now
  let offset = 0
  Date.now = () => real() + offset
  try {
    await body((ms) => offset += ms)
  } finally {
    Date.now = real
  }
}

Deno.test('confirm_action: nothing open, a bad decision, no, and yes', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, {
        ok: false,
        code: 'nothing_open',
        say: 'There is nothing waiting to be confirmed.',
      })
      assert.equal(confirmBodies(r).length, 0)

      await call.tool('pause_session', { pc: 3 })
      assert.equal((await call.tool('confirm_action', { decision: 'maybe' })).answer.code, 'bad_input')
      assert.equal((await call.tool('confirm_action', { decision: '' })).answer.code, 'bad_input')
      assert.equal(confirmBodies(r).length, 0) // still open

      assert.deepEqual((await call.tool('confirm_action', { decision: ' No ' })).answer, { ok: true, say: 'Cancelled.' })
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false])
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open') // cleared

      await call.tool('pause_session', { pc: 4 })
      skip(MIN_ANSWER_MS)
      assert.deepEqual((await call.tool('confirm_action', { decision: 'YES' })).answer, {
        ok: true,
        say: 'Done: Pause PC 4',
      })
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false, true])
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open') // once only
    })
  })
})

Deno.test('confirm_action: a yes right after the proposal is too_soon and keeps it; a no is never delayed', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      await call.tool('pause_session', { pc: 3 })
      const tooSoon = {
        ok: false,
        code: 'too_soon',
        say: 'Read the question to the person and wait for their answer before you confirm.',
      }
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, tooSoon)
      skip(MIN_ANSWER_MS - 1)
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, tooSoon)
      assert.equal(confirmBodies(r).length, 0) // nothing confirmed, nothing declined

      skip(1) // now it has been long enough, and the same proposal is still open
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.say, 'Done: Pause PC 3')
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [true])

      await call.tool('pause_session', { pc: 4 })
      assert.deepEqual((await call.tool('confirm_action', { decision: 'no' })).answer, { ok: true, say: 'Cancelled.' })
    })
  })
})

Deno.test('confirm_action: a tap is required and the proposal stays; another failure is said and clears it', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      await call.tool('record_expense', { amount: 120, note: 'tea' })
      skip(MIN_ANSWER_MS)
      const tapRequired = {
        ok: false,
        code: 'tap_required',
        say: 'Please tap Confirm on your screen.',
      }
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, tapRequired)
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, tapRequired) // kept
      const proposalId = confirmBodies(r)[0].proposalId
      const tapped = await fetch(`${r.tools.origin}/_tap/${proposalId}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t' },
      })
      assert.equal(tapped.status, 200)
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, {
        ok: true,
        say: 'Done: Record Rs 120 for tea',
      })

      // Any other answer from the app is said, and the proposal is cleared.
      await call.tool('pause_session', { pc: 2 })
      skip(MIN_ANSWER_MS)
      await r.tools.close()
      assert.deepEqual((await call.tool('confirm_action', { decision: 'yes' })).answer, {
        ok: false,
        code: 'tool_failed',
        say: 'The tool did not answer',
      })
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open')
    })
  })
})

Deno.test('confirm_action: a second action declines the first, and yes confirms only the second', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      await call.tool('pause_session', { pc: 3 })
      skip(MIN_ANSWER_MS)
      await call.tool('pause_session', { pc: 5 })
      const before = confirmBodies(r)
      assert.deepEqual(before.map((b) => b.ok), [false])
      skip(MIN_ANSWER_MS) // the clock restarts with the new proposal
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.say, 'Done: Pause PC 5')
      const all = confirmBodies(r)
      assert.deepEqual(all.map((b) => b.ok), [false, true])
      assert.notEqual(all[0].proposalId, all[1].proposalId)
    })
  })
})

Deno.test('confirm_action: a yes after the 2-minute window is nothing_open and never reaches the app as ok', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      await call.tool('pause_session', { pc: 3 })
      skip(111_000)
      const late = await call.tool('confirm_action', { decision: 'yes' })
      assert.equal(late.answer.code, 'nothing_open')
      assert.ok(!confirmBodies(r).some((b) => b.ok))
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false]) // declined best-effort
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open') // cleared
    })
  })
})

Deno.test('a read tool after a proposal clears and declines it', async () => {
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r)
      await call.tool('pause_session', { pc: 3 })
      assert.equal((await call.tool('get_floor', {})).answer.ok, true)
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false])
      skip(MIN_ANSWER_MS)
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open')
      assert.ok(!confirmBodies(r).some((b) => b.ok))
    })
  })
})

Deno.test('an unknown tool, bad input and a call past the limit each drop the open proposal first', async () => {
  const cases: { name: string; run: (call: Awaited<ReturnType<typeof started>>) => Promise<string | undefined> }[] = [
    { name: 'unknown tool', run: async (c) => (await c.tool('no_such_tool', {})).answer.code },
    { name: 'bad input', run: async (c) => (await c.tool('pause_session', { pc: SECRET_INPUT })).answer.code },
  ]
  for (const { name, run } of cases) {
    await rig(async (r) => {
      await withClock(async (skip) => {
        const call = await started(r)
        await call.tool('pause_session', { pc: 3 })
        assert.ok(['unknown_tool', 'bad_input'].includes((await run(call)) ?? ''), name)
        assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false], name) // declined to the app
        skip(MIN_ANSWER_MS)
        assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'nothing_open', name)
        assert.ok(!confirmBodies(r).some((b) => b.ok), name)
      })
    })
  }
  await rig(async (r) => {
    await withClock(async (skip) => {
      const call = await started(r, { limits: { toolCalls: 2 } })
      await call.tool('pause_session', { pc: 3 })
      assert.equal((await call.tool('confirm_action', { decision: 'yes' })).answer.code, 'too_soon') // the second call
      assert.equal((await call.tool('get_floor', {})).answer.code, 'limit')
      assert.deepEqual(confirmBodies(r).map((b) => b.ok), [false]) // dropped though refused
      skip(MIN_ANSWER_MS)
      assert.ok(!confirmBodies(r).some((b) => b.ok)) // and nothing confirms it later
    })
  })
})

Deno.test('the gateway rules: the action word wins over stop, and confirm waits for the answer', () => {
  assert.ok(GATEWAY_RULES.includes('"stop it" after "Stop Pool 1?"'))
  assert.ok(GATEWAY_RULES.includes("The action's own word always wins"))
  assert.ok(GATEWAY_RULES.includes('when the action itself is something else'))
  assert.ok(GATEWAY_RULES.includes('never in the same turn as the action tool'))
  for (const line of GATEWAY_RULES.split('\n')) assert.ok(line.length <= 120, line)
})

Deno.test('the gateway rules: each paragraph only when its tool is listed', () => {
  const prompt = (specs: ToolSpec[]) =>
    buildConfig(
      {
        callId: 'c',
        request: { voice: { system: 'You are Pixel.', firstMessage: 'f', llm: { provider: 'p', config: {} } } },
        specs,
        toolSecret: 't',
        eventSecret: 'e',
      } as unknown as Session,
      PUBLIC_URL,
    ).system_prompt as string
  const read = SPECS.find((spec) => spec.risk === 'read') as ToolSpec

  // Both (a staff call on a deep or hybrid brain): both paragraphs, as before the split.
  assert.equal(gatewayRules([read, CONFIRM_ACTION, ASK_PIXEL]), GATEWAY_RULES)
  assert.equal(prompt([read, CONFIRM_ACTION, ASK_PIXEL]), `You are Pixel.\n\n${GATEWAY_RULES}`)

  // confirm_action only (a public caller with join_waitlist on a direct brain): no word about ask_pixel.
  const confirmOnly = prompt([read, CONFIRM_ACTION])
  assert.equal(confirmOnly, `You are Pixel.\n\n${CONFIRM_ACTION_RULES}`)
  assert.ok(!confirmOnly.includes('ask_pixel'))

  // ask_pixel only (reads on a hybrid brain, no action): no word about confirm_action.
  const askOnly = prompt([read, ASK_PIXEL])
  assert.equal(askOnly, `You are Pixel.\n\n${ASK_PIXEL_RULES}`)
  assert.ok(!askOnly.includes('confirm_action'))

  // Neither: the app's prompt alone.
  assert.equal(gatewayRules([read]), '')
  assert.equal(prompt([read]), 'You are Pixel.')
  assert.equal(prompt([]), 'You are Pixel.')
})

// ask_pixel: the deep brain is a scripted model behind a stubbed fetch.

const LLM = 'https://llm.example.test'

interface Wire {
  tools: string[]
  messages: { role: string; content: string | null }[]
}

/** Answers the deep model's calls from `script` in order; a `null` step never answers (until aborted). */
function scripted(script: (Record<string, unknown> | null)[]) {
  const seen: Wire[] = []
  const realFetch = globalThis.fetch
  let next = 0
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith(LLM)) return realFetch(input, init)
    const body = JSON.parse(String(init?.body))
    seen.push({
      tools: (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name),
      messages: body.messages,
    })
    const step = script[next++]
    if (step === null || step === undefined) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    return Promise.resolve(Response.json({ choices: [{ message: step }], usage: { prompt_tokens: 5, completion_tokens: 5 } }))
  }
  return { seen, restore: () => globalThis.fetch = realFetch }
}

const callOf = (id: string, name: string) => ({
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }],
})
const answer = (content: string) => ({ content })
const BRAINS = ['hybrid', 'delegate'] as const

Deno.test('ask_pixel: two reads then an answer; only read tools are offered; a follow-up has the history', async () => {
  for (const brain of BRAINS) {
    await rig(async (r) => {
      const call = await started(r, { brain, directTools: ['get_floor'] })
      const model = scripted([
        callOf('c1', 'get_floor'),
        callOf('c2', 'get_today'),
        answer('Three PCs are busy and takings are Rs 4,820.'),
        answer('Ravi has forty minutes left.'),
      ])
      try {
        const first = await call.tool('ask_pixel', { request: 'How is the café doing?' })
        assert.deepEqual(first.answer, { ok: true, say: 'Three PCs are busy and takings are Rs 4,820.' })
        const reads = r.tools.seen.filter((s) => ['/get_floor', '/get_today'].includes(s.path)).map((s) => s.path)
        assert.deepEqual(reads, ['/get_floor', '/get_today'])
        for (const wire of model.seen) {
          assert.deepEqual(wire.tools, ['get_floor', 'get_today', 'get_dues']) // no action, no gateway tool
        }
        assert.equal(model.seen.length, 3)

        const second = await call.tool('ask_pixel', { request: 'And how long has Ravi got?' })
        assert.deepEqual(second.answer, { ok: true, say: 'Ravi has forty minutes left.' })
        const texts = model.seen[3].messages.map((m) => m.content)
        assert.ok(texts.includes('How is the café doing?'))
        assert.ok(texts.includes('Three PCs are busy and takings are Rs 4,820.'))
        assert.equal(texts.at(-1), 'And how long has Ravi got?')
      } finally {
        model.restore()
      }
    })
  }
})

Deno.test('ask_pixel: the history keeps the last 12 messages; an action tool is refused if called', async () => {
  await rig(async (r) => {
    const call = await started(r, { brain: 'delegate' })
    const model = scripted([
      callOf('c1', 'pause_session'),
      answer('I cannot do that.'),
      ...Array.from({ length: 10 }, (_, i) => answer(`Answer ${i}`)),
    ])
    try {
      const first = await call.tool('ask_pixel', { request: 'Pause PC 3' })
      assert.equal(first.answer.ok, true)
      assert.equal(r.tools.seen.filter((s) => s.path === '/pause_session').length, 0) // never reached the app
      assert.equal(confirmBodies(r).length, 0)
      for (let i = 0; i < 10; i++) await call.tool('ask_pixel', { request: `Question ${i}` })
      const last = model.seen.at(-1)!
      assert.ok(last.messages.length <= 12 + 2) // the system message, the new question, and at most 12 kept
    } finally {
      model.restore()
    }
  })
})

Deno.test('ask_pixel: a timeout, a model failure, an empty answer and a bad request fail in words', async () => {
  const failure = { ok: false, say: "I couldn't work that out. Try asking in a simpler way." }
  await rig(async (r) => {
    const call = await started(r, { brain: 'delegate', deepLimits: { ms: 50 } })
    const model = scripted([null])
    try {
      const slow = await call.tool('ask_pixel', { request: 'Slow one' })
      assert.deepEqual(slow.answer, { ...failure, code: 'timeout' })
    } finally {
      model.restore()
    }
  })
  await rig(async (r) => {
    const call = await started(r, { brain: 'delegate' })
    const model = scripted([answer('')])
    try {
      assert.deepEqual((await call.tool('ask_pixel', { request: 'Say nothing' })).answer.say, failure.say)
      assert.equal((await call.tool('ask_pixel', { request: '' })).answer.code, 'bad_input')
      assert.equal((await call.tool('ask_pixel', { request: 'x'.repeat(501) })).answer.code, 'bad_input')
    } finally {
      model.restore()
    }
  })
})

Deno.test('ask_pixel: a session without a deep brain answers not_built', async () => {
  const session = { request: {} } as unknown as Session
  const outcome = await fixedHandlers.ask_pixel(session, { request: 'anything' })
  assert.deepEqual(outcome.answer, { ok: false, code: 'not_built', say: "I can't do that yet." })
})

Deno.test('the phone line: the app decides; every refusal is { allow: false }; a wrong or unset secret is 404', async () => {
  const LINE = 'line-secret-for-tests'
  const NUMBER = '+910000000000'
  let mode: 'allow' | 'deny' | 'error' | 'slow' = 'allow'
  let request: Record<string, unknown> | null = null
  const app = serve(async () => {
    if (mode === 'error') return new Response('{}', { status: 500 })
    if (mode === 'deny') return Response.json({ allow: false })
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 5500))
    return Response.json(request)
  })
  const env = { VOICE_LINE_URL: `${app.origin}/agent-line`, VOICE_LINE_SECRET: LINE }
  try {
    await rig(async (r) => {
      const { heykoala: _h, participant: _p, ...phone } = startRequest(r)
      request = phone as never
      let room = 0
      const ask = (secret = LINE, body: Record<string, unknown> = { phone_number: NUMBER }) =>
        r.call(`/v1/voice/line/${secret}`, { body: { room_name: `phone-room-${++room}`, ...body } })

      mode = 'allow'
      const res = await ask()
      assert.equal(res.status, 200)
      const config = await res.json()
      assert.equal(config.allow, true)
      assert.ok(config.tools.length > 0)
      assert.ok(names(config).includes('get_floor'))
      const sent = app.seen[0]
      assert.equal(sent.headers.get('Authorization'), `Bearer ${SERVER_TOKEN}`)
      assert.deepEqual(JSON.parse(sent.body), { roomName: 'phone-room-1', phoneNumber: NUMBER })

      // HeyKoala retrying for the same room: the same answer, and the app is not asked again (no second call record).
      const retry = await r.call(`/v1/voice/line/${LINE}`, { body: { room_name: 'phone-room-1', phone_number: NUMBER } })
      assert.deepEqual(await retry.json(), config)
      assert.equal(app.seen.length, 1)

      // The number may come as from_number; a withheld one reaches the app as empty, for the app to decide.
      request = { ...phone, callId: newCallId() }
      await ask(LINE, { from_number: NUMBER })
      assert.equal(JSON.parse(app.seen[1].body).phoneNumber, NUMBER)
      request = { ...phone, callId: newCallId() }
      await ask(LINE, { phone_number: 'unknown' })
      assert.equal(JSON.parse(app.seen[2].body).phoneNumber, '')
      request = phone as never
      // The session is the same as a web one: its tools run, and its end is forwarded to the app.
      const secret = config.tools[0].headers.Authorization.replace('Bearer ', '')
      const tool = await r.call('/v1/voice/tool/get_floor', { headers: { Authorization: `Bearer ${secret}` } })
      assert.equal(tool.status, 200)
      const eventSecret = config.call_event_webhook.webhook_url.split('/').pop()
      await r.call(`/v1/voice/events/${eventSecret}`, { body: { event: 'room_finished' } })
      assert.ok(r.events.seen.some((s) => s.path === '/agent-events'))
      // Never the number in a log line.
      assert.ok(!r.lines.join('|').includes(NUMBER))
      assert.ok(!r.lines.join('|').includes(LINE))

      mode = 'deny'
      assert.deepEqual(await (await ask()).json(), { allow: false })
      mode = 'error'
      assert.deepEqual(await (await ask()).json(), { allow: false })
      mode = 'allow'
      request = { ...phone, callId: 'not-hex' }
      assert.deepEqual(await (await ask()).json(), { allow: false })
      assert.equal((await ask('wrong-secret')).status, 404)

      // The line's key: 32 lowercase hex in the path goes to the app in the body; anything else is the same 404.
      const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
      const before = app.seen.length
      request = { ...phone, callId: newCallId() }
      const keyed = await r.call(`/v1/voice/line/${LINE}/${KEY}`, { body: { room_name: 'keyed-room', phone_number: NUMBER } })
      assert.equal((await keyed.json()).allow, true)
      assert.deepEqual(JSON.parse(app.seen[before].body), { roomName: 'keyed-room', phoneNumber: NUMBER, lineKey: KEY })
      // A retry for the same room is answered from the cache, whatever the key.
      const again = await r.call(`/v1/voice/line/${LINE}/${KEY}`, { body: { room_name: 'keyed-room', phone_number: NUMBER } })
      assert.equal((await again.json()).allow, true)
      assert.equal(app.seen.length, before + 1)
      for (const bad of [KEY.toUpperCase(), KEY.slice(1), `${KEY}0`, 'z'.repeat(32), `${KEY}/x`]) {
        const res = await r.call(`/v1/voice/line/${LINE}/${bad}`, { body: { room_name: 'bad-key', phone_number: NUMBER } })
        assert.equal(res.status, 404)
      }
      assert.equal((await r.call(`/v1/voice/line/wrong-secret/${KEY}`, { body: { room_name: 'x' } })).status, 404)
      assert.equal(app.seen.length, before + 1)
      assert.ok(!r.lines.join('|').includes(KEY))
    }, { env })
    await rig(async (r) => {
      const res = await r.call(`/v1/voice/line/${LINE}`, { body: { room_name: 'r', phone_number: NUMBER } })
      assert.equal(res.status, 404) // VOICE_LINE_SECRET unset
    })
    await rig(async (r) => {
      mode = 'slow'
      const res = await r.call(`/v1/voice/line/${LINE}`, { body: { room_name: 'r', phone_number: NUMBER } })
      assert.deepEqual(await res.json(), { allow: false }) // the app timed out
    }, { env })
  } finally {
    await app.close()
  }
})

Deno.test('/v1/voice/inbound: connect (with and without previous), remove, not_set_up, refusal, bad input, token', async () => {
  const LINE = 'line-secret-for-tests'
  const NUMBER = '+910000000000'
  const access = { baseUrl: HK, apiKey: HK_KEY }
  const env = { VOICE_LINE_SECRET: LINE }
  let configureStatus = 201
  let configureDetail = ''
  let deleteStatus = 200
  let deleteBody = '{}'
  await rig(async (r) => {
    const ask = (body: unknown, headers = r.admin) => r.call('/v1/voice/inbound', { headers, body })
    const connect = { phoneNumber: NUMBER, provider: 'plivo' }
    const originalFetch = globalThis.fetch
    const seen: { method: string; url: string; key: string | null; body: string }[] = []
    globalThis.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.includes('/inbound/')) return originalFetch(input, init)
      seen.push({
        method: String(init?.method),
        url,
        key: new Headers(init?.headers).get('X-API-Key'),
        body: String(init?.body ?? ''),
      })
      if (init?.method === 'DELETE') return Promise.resolve(new Response(deleteBody, { status: deleteStatus }))
      return Promise.resolve(
        configureStatus === 201
          ? Response.json({ phone_number: NUMBER, sip_trunk_id: 'T2', dispatch_rule_id: 'R2', message: 'ok' }, {
            status: 201,
          })
          : Response.json({ detail: configureDetail || `Bad number, key ${HK_KEY}` }, { status: configureStatus }),
      )
    }
    try {
      let res = await ask({ heykoala: access, connect })
      assert.deepEqual(await res.json(), { ok: true, trunkId: 'T2', ruleId: 'R2' })
      assert.equal(seen.length, 1)
      assert.equal(seen[0].key, HK_KEY)
      assert.deepEqual(JSON.parse(seen[0].body), {
        phone_number: NUMBER,
        webhook_url: `${PUBLIC_URL}/v1/voice/line/${LINE}`,
        provider: 'plivo',
        noise_cancellation: true,
        noise_cancellation_provider: 'krisp_viva',
        noise_cancellation_level: 75,
        recording_disclosure: false,
      })

      // With the line's key, the registered address carries it; a bad key is refused before HeyKoala is asked.
      const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
      seen.length = 0
      res = await ask({ heykoala: access, connect: { ...connect, lineKey: KEY } })
      assert.equal((await res.json()).ok, true)
      assert.equal(JSON.parse(seen[0].body).webhook_url, `${PUBLIC_URL}/v1/voice/line/${LINE}/${KEY}`)
      for (const bad of ['ABC', KEY.toUpperCase(), 5, null]) {
        assert.equal((await ask({ heykoala: access, connect: { ...connect, lineKey: bad } })).status, 400)
      }
      assert.equal(seen.length, 1)

      seen.length = 0
      deleteStatus = 404 // already gone: fine
      res = await ask({ heykoala: access, connect, previous: { trunkId: 'T1', ruleId: 'R1' } })
      assert.equal((await res.json()).ok, true)
      assert.deepEqual(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`), [
        'DELETE /inbound/T1/R1',
        'POST /inbound/configure',
      ])

      seen.length = 0
      res = await ask({ heykoala: access, remove: { trunkId: 'T2', ruleId: 'R2' } })
      assert.deepEqual(await res.json(), { ok: true })
      assert.equal(seen[0].method, 'DELETE')

      // A dispatch rule already gone: HeyKoala answers 500 but the trunk is removed, so it counts as removed.
      deleteStatus = 500
      deleteBody = '{"detail":"Dispatch rule SDR_9 not found"}'
      assert.deepEqual(await (await ask({ heykoala: access, remove: { trunkId: 'T2', ruleId: 'R2' } })).json(), { ok: true })
      deleteBody = '<html>upstream error</html>'
      const failedRemove = await (await ask({ heykoala: access, remove: { trunkId: 'T2', ruleId: 'R2' } })).json()
      assert.equal(failedRemove.code, 'voice_failed')
      assert.ok(failedRemove.detail.startsWith('500'))
      deleteStatus = 200

      configureStatus = 422
      const refused = await (await ask({ heykoala: access, connect })).json()
      assert.equal(refused.code, 'voice_failed')
      assert.ok(refused.detail.startsWith('422 Bad number'))
      assert.ok(!JSON.stringify(refused).includes(HK_KEY))

      // A number HeyKoala already holds: said plainly, with the trunk's id found inside escaped JSON text.
      configureStatus = 500
      configureDetail = 'twirp error: Conflicting inbound SIP Trunks: \\"ST_abc123\\" and \\"ST_new\\"'
      const conflict = await (await ask({ heykoala: access, connect })).json()
      assert.equal(conflict.code, 'voice_failed')
      assert.ok(conflict.detail.includes('already_registered'))
      assert.ok(conflict.detail.includes('ST_abc123'))
      configureDetail = ''

      for (const bad of [
        { heykoala: access },
        { heykoala: access, connect: { phoneNumber: '12345', provider: 'plivo' } },
        { heykoala: access, connect: { phoneNumber: NUMBER, provider: 'other' } },
        { heykoala: access, connect, previous: { trunkId: '', ruleId: 'R' } },
        { heykoala: access, remove: { trunkId: 'T', ruleId: 'x'.repeat(201) } },
        { heykoala: { baseUrl: 'http://x.test', apiKey: 'k' }, remove: { trunkId: 'T', ruleId: 'R' } },
      ]) assert.equal((await ask(bad)).status, 400)
      assert.equal((await ask({ heykoala: access, connect }, {})).status, 401)
      const logged = r.lines.join('|')
      assert.ok(!logged.includes(NUMBER) && !logged.includes(LINE) && !logged.includes(HK_KEY))
    } finally {
      globalThis.fetch = originalFetch
    }
  }, { env })
  await rig(async (r) => {
    const res = await r.call('/v1/voice/inbound', {
      headers: r.admin,
      body: { heykoala: access, remove: { trunkId: 'T', ruleId: 'R' } },
    })
    assert.deepEqual(await res.json(), { ok: false, code: 'not_set_up' }) // VOICE_LINE_SECRET unset
  })
})
