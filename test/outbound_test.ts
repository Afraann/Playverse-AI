// Outbound calls: HeyKoala is a stubbed fetch, the app's queue is an injected fetch, the app's event receiver is a local
// stub. Nothing leaves the machine; every key, token, number and message here is made up.

import assert from 'node:assert/strict'
import { makeServer } from '../server/main.ts'
import { OutboundStore, parseOutboundJob } from '../server/voice/outbound.ts'

const TOKEN = 'server-token-for-tests'
const HK = 'https://worker.heykoala.ai'
const HK_KEY = 'HEYKOALA-KEY-for-tests'
const EVENTS_TOKEN = 'EVENTS-TOKEN-for-tests'
const PUBLIC_URL = 'https://tunnel.example.test'
const TO = '+919876500011'
const FROM = '+918012345678'
const MESSAGE = 'Your printer at the counter has been offline since morning.'
const QUEUE = 'https://app.example.test/functions/v1/agent-alerts'

const newId = () => crypto.randomUUID().replaceAll('-', '')

interface Seen {
  url: string
  headers: Headers
  body: string
}

async function rig(
  body: (r: Rig) => Promise<void>,
  options: { hk?: () => Response; env?: Record<string, string | undefined>; due?: unknown[] } = {},
) {
  const received: Seen[] = []
  const events = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    received.push({ url: req.url, headers: req.headers, body: await req.text() })
    return new Response('{}')
  })
  const eventsOrigin = `http://127.0.0.1:${events.addr.port}`
  const hk: Seen[] = []
  const queue: Seen[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith(HK)) return realFetch(input, init)
    hk.push({ url, headers: new Headers(init?.headers), body: String(init?.body ?? '') })
    return Promise.resolve(
      options.hk?.() ?? Response.json({
        total: 1,
        successful: 1,
        failed: 0,
        results: [{ phone_number: TO, success: true, message: 'ok', room_name: 'call-room-1' }],
      }),
    )
  }
  const lines: string[] = []
  const env: Record<string, string | undefined> = {
    AGENT_SERVER_TOKEN: TOKEN,
    ALLOWED_TOOL_ORIGINS: eventsOrigin,
    PUBLIC_URL,
    ...options.env,
  }
  const queueFetch = (_url: string | URL | Request, init?: RequestInit) => {
    const payload = String(init?.body ?? '')
    queue.push({ url: String(_url), headers: new Headers(init?.headers), body: payload })
    const action = JSON.parse(payload).action
    return Promise.resolve(Response.json(action === 'due' ? { calls: options.due ?? [] } : { ok: true }))
  }
  const server = makeServer({
    env: (name) => env[name],
    log: (line) => lines.push(line),
    fetch: queueFetch as typeof fetch,
  })
  const call = (path: string, payload: unknown = {}, headers: Record<string, string> = {}) =>
    server.handler(
      new Request(`http://gateway.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload),
      }),
    )
  const admin = { Authorization: `Bearer ${TOKEN}` }
  const job = (over: Record<string, unknown> = {}) => ({
    callId: newId(),
    heykoala: { baseUrl: HK, apiKey: HK_KEY },
    to: TO,
    from: FROM,
    trunkId: 'ST_abc123',
    message: MESSAGE,
    events: { url: `${eventsOrigin}/agent-events`, token: EVENTS_TOKEN },
    ...over,
  })
  try {
    await body({ call, admin, job, hk, queue, received, lines, server, eventsOrigin })
  } finally {
    globalThis.fetch = realFetch
    await events.shutdown()
  }
}

interface Rig {
  call: (path: string, payload?: unknown, headers?: Record<string, string>) => Promise<Response>
  admin: Record<string, string>
  job: (over?: Record<string, unknown>) => Record<string, unknown>
  hk: Seen[]
  queue: Seen[]
  received: Seen[]
  lines: string[]
  server: ReturnType<typeof makeServer>
  eventsOrigin: string
}

const path = (url: string) => new URL(url).pathname

/** Places a job and returns the config path HeyKoala was given. */
async function place(r: Rig, job = r.job()) {
  const res = await r.call('/v1/voice/outbound', job, r.admin)
  const answer = await res.json()
  const webhook = JSON.parse(r.hk.at(-1)?.body ?? '{}').webhook_url as string | undefined
  return { res, answer, webhook: webhook ? path(webhook) : '', job }
}

Deno.test('a job is placed: the /call body, the config by its secret, the same again on a repeat', async () => {
  await rig(async (r) => {
    const { res, answer, webhook, job } = await place(r)
    assert.equal(res.status, 200)
    assert.deepEqual(answer, { ok: true, roomName: 'call-room-1' })
    assert.equal(path(r.hk[0].url), '/call')
    assert.equal(r.hk[0].headers.get('X-API-Key'), HK_KEY)
    const sent = JSON.parse(r.hk[0].body)
    assert.deepEqual(sent.phone_numbers, [TO])
    assert.equal(sent.from_number, FROM)
    assert.equal(sent.sip_trunk_id, 'ST_abc123')
    assert.equal(sent.recording_disclosure, false)
    assert.equal(sent.noise_cancellation, true)
    assert.match(webhook, /^\/v1\/voice\/outbound\/config\/[A-Za-z0-9_-]{22,}$/)
    assert.ok(sent.webhook_url.startsWith(`${PUBLIC_URL}/v1/voice/outbound/config/`))

    const first = await (await r.call(webhook)).json()
    assert.equal(first.allow, true)
    assert.equal(first.model_type, 'standard')
    assert.deepEqual(first.tools, [])
    assert.equal(first.uninterruptible_greeting, true)
    assert.equal(first.first_message, 'Hello, this is Pixel, an AI assistant from Playverse. ' + MESSAGE)
    assert.ok(first.system_prompt.endsWith('\n\nThe message: ' + MESSAGE))
    assert.equal(first.max_call_duration, 90)
    assert.equal(first.max_silence_seconds, 10)
    assert.equal(first.thinking_sound, false)
    assert.equal(first.llm_config.provider, 'inference')
    assert.deepEqual(first.metadata, { call: job.callId })
    assert.ok(first.call_event_webhook.webhook_url.startsWith(`${PUBLIC_URL}/v1/voice/outbound-events/`))
    assert.deepEqual(await (await r.call(webhook)).json(), first)
    assert.deepEqual(await (await r.call('/v1/voice/outbound/config/unknown-secret')).json(), { allow: false })
  })
})

Deno.test('the app\'s voice settings are cleaned like a call\'s', async () => {
  await rig(async (r) => {
    const voice = { tts: { provider: 'inference', config: { model: 'm', voice: 'v', speed: 2 } } }
    const { webhook } = await place(r, r.job({ voice }))
    const config = await (await r.call(webhook)).json()
    assert.deepEqual(config.tts_config, { provider: 'inference', config: { model: 'm', voice: 'v' } })
  })
})

Deno.test('a failed call is reported with HeyKoala\'s error, the key scrubbed', async () => {
  await rig(async (r) => {
    const { res, answer } = await place(r, r.job())
    assert.equal(res.status, 200)
    assert.equal(answer.ok, true)
  })
  const failing = () =>
    Response.json({
      total: 1,
      successful: 0,
      failed: 1,
      results: [{ phone_number: TO, success: false, message: `Trunk refused ${HK_KEY}`, error: `no route ${HK_KEY}` }],
    })
  await rig(async (r) => {
    const { res, answer } = await place(r)
    assert.equal(res.status, 502)
    assert.equal(answer.ok, false)
    assert.equal(answer.code, 'voice_failed')
    assert.equal(answer.detail, 'no route [key]')
  }, { hk: failing })
  await rig(async (r) => {
    const { answer } = await place(r)
    assert.equal(answer.code, 'voice_failed')
    assert.ok(!JSON.stringify(answer).includes(HK_KEY))
  }, { hk: () => new Response(`{"detail":"bad key ${HK_KEY}"}`, { status: 401 }) })
})

Deno.test('a bad job is refused and nothing is placed', async () => {
  await rig(async (r) => {
    for (
      const bad of [
        r.job({ to: '12345' }),
        r.job({ from: 'nope' }),
        r.job({ callId: 'short' }),
        r.job({ trunkId: 'bad id' }),
        r.job({ message: '' }),
        r.job({ message: 'x'.repeat(301) }),
        r.job({ heykoala: { baseUrl: 'http://worker.heykoala.ai', apiKey: 'k' } }),
        r.job({ events: { url: 'https://elsewhere.example.test/x', token: 't' } }),
        r.job({ voice: { llm: 'gpt' } }),
      ]
    ) {
      const res = await r.call('/v1/voice/outbound', bad, r.admin)
      assert.equal(res.status, 400)
      assert.deepEqual(await res.json(), { ok: false, code: 'bad_request' })
    }
    assert.equal(r.hk.length, 0)
    assert.equal((await r.call('/v1/voice/outbound', r.job())).status, 401)
  })
})

Deno.test('without a public https address a job is not_set_up', async () => {
  await rig(async (r) => {
    const res = await r.call('/v1/voice/outbound', r.job(), r.admin)
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { ok: false, code: 'not_set_up' })
    assert.equal(r.hk.length, 0)
  }, { env: { PUBLIC_URL: undefined } })
})

Deno.test('the end is forwarded once; a repeat is acknowledged; an unknown secret is 404', async () => {
  await rig(async (r) => {
    const { webhook, job } = await place(r)
    const config = await (await r.call(webhook)).json()
    const eventPath = path(config.call_event_webhook.webhook_url)
    const started = await (await r.call(eventPath, { event: 'room_started' })).json()
    assert.deepEqual(started, { ok: true })
    assert.equal(r.received.length, 0)
    const ended = await r.call(eventPath, { event: 'room_finished', call_duration_seconds: 31 })
    assert.deepEqual(await ended.json(), { ok: true })
    assert.equal(r.received.length, 1)
    assert.equal(r.received[0].headers.get('Authorization'), `Bearer ${EVENTS_TOKEN}`)
    assert.deepEqual(JSON.parse(r.received[0].body), { callId: job.callId, seconds: 31, reason: 'room_finished' })
    const again = await r.call(eventPath, { event: 'room_finished', call_duration_seconds: 31 })
    assert.deepEqual(await again.json(), { ok: true, duplicate: true })
    assert.equal(r.received.length, 1)
    assert.equal((await r.call('/v1/voice/outbound-events/unknown-secret', {})).status, 404)
  })
})

Deno.test('the poller takes due calls, places them, reports each result', async () => {
  const good = { callId: newId(), to: TO, from: FROM, trunkId: 'ST_abc123', message: MESSAGE }
  const jobs = [
    { ...good, heykoala: { baseUrl: HK, apiKey: HK_KEY } },
    { ...good, callId: newId(), to: 'bad', heykoala: { baseUrl: HK, apiKey: HK_KEY } },
    { callId: 'not-an-id' },
  ]
  await rig(async (r) => {
    await r.server.pollOutbound()
    assert.equal(r.queue[0].headers.get('Authorization'), `Bearer ${TOKEN}`)
    assert.deepEqual(JSON.parse(r.queue[0].body), { action: 'due' })
    const results = r.queue.slice(1).map((q) => JSON.parse(q.body)).filter((q) => q.action === 'result')
    assert.equal(results.length, 2) // the third has no valid id: nothing to report
    assert.deepEqual(results[0], { action: 'result', callId: jobs[0].callId, ok: true, roomName: 'call-room-1' })
    assert.equal(results[1].callId, (jobs[1] as { callId: string }).callId)
    assert.equal(results[1].ok, false)
    assert.equal(results[1].error, 'bad_request')
    assert.equal(r.hk.length, 1)
  }, { env: { VOICE_OUTBOUND_URL: QUEUE }, due: jobs })
})

Deno.test('the poller caps a round at three jobs, and does nothing without its env', async () => {
  const many = Array.from({ length: 5 }, () => ({ callId: newId() }))
  await rig(async (r) => {
    await r.server.pollOutbound()
    assert.equal(r.queue.length, 1 + 3 + 1) // due, three results, then the transcripts ask
  }, { env: { VOICE_OUTBOUND_URL: QUEUE }, due: many })
  await rig(async (r) => {
    await r.server.pollOutbound()
    const stop = r.server.startPolling()
    stop()
    assert.equal(r.queue.length, 0)
  })
})

Deno.test('line-url: the address with its settings, not_set_up without', async () => {
  await rig(async (r) => {
    const res = await r.call('/v1/voice/line-url', {}, r.admin)
    assert.deepEqual(await res.json(), { ok: true, url: `${PUBLIC_URL}/v1/voice/line/LINE-secret_1` })
    assert.equal((await r.call('/v1/voice/line-url')).status, 401)
    const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const keyed = await r.call('/v1/voice/line-url', { lineKey: KEY }, r.admin)
    assert.deepEqual(await keyed.json(), { ok: true, url: `${PUBLIC_URL}/v1/voice/line/LINE-secret_1/${KEY}` })
    assert.equal((await r.call('/v1/voice/line-url', { lineKey: 'nope' }, r.admin)).status, 400)
  }, { env: { VOICE_LINE_SECRET: 'LINE-secret_1' } })
  await rig(async (r) => {
    assert.deepEqual(await (await r.call('/v1/voice/line-url', {}, r.admin)).json(), { ok: false, code: 'not_set_up' })
  })
  await rig(async (r) => {
    assert.deepEqual(await (await r.call('/v1/voice/line-url', {}, r.admin)).json(), { ok: false, code: 'not_set_up' })
  }, { env: { VOICE_LINE_SECRET: 'x', PUBLIC_URL: undefined } })
})

Deno.test('no log line holds a number, the message, a key or a secret', async () => {
  await rig(async (r) => {
    const { webhook, job } = await place(r)
    const config = await (await r.call(webhook)).json()
    const eventPath = path(config.call_event_webhook.webhook_url)
    await r.call(eventPath, { event: 'room_finished', call_duration_seconds: 5 })
    await r.call(eventPath, { event: 'room_finished' })
    await place(r, r.job({ to: 'bad' }))
    const logged = r.lines.join('\n') + '\n' + JSON.stringify(r.lines)
    assert.ok(r.lines.length >= 3)
    assert.ok(logged.includes(job.callId as string))
    const secrets = [TO, FROM, MESSAGE, 'printer', HK_KEY, EVENTS_TOKEN, TOKEN, webhook.split('/').pop()!, eventPath.split('/').pop()!]
    for (const secret of secrets) assert.ok(!logged.includes(secret), `a log line holds ${secret.slice(0, 6)}`)
  })
})

Deno.test('the store: secrets are random, an expired call is dropped, an ended one is remembered then forgotten', () => {
  let now = 1000
  const store = new OutboundStore(() => now)
  const job = parseOutboundJob({
    callId: newId(),
    heykoala: { baseUrl: HK, apiKey: 'k' },
    to: TO,
    from: FROM,
    trunkId: 'ST_x',
    message: 'm',
  }, [])!
  const call = store.add(job, PUBLIC_URL)
  assert.notEqual(call.configSecret, call.eventSecret)
  assert.ok(call.eventSecret.length >= 22)
  assert.equal(store.byConfigSecret(call.configSecret), call)
  store.end(call)
  assert.equal(store.byEventSecret(call.eventSecret), null)
  assert.ok(store.endedRecently(call.eventSecret))
  now += 11 * 60 * 1000
  store.sweep()
  assert.ok(!store.endedRecently(call.eventSecret))
  const second = store.add({ ...job, callId: newId() }, PUBLIC_URL)
  now += 16 * 60 * 1000
  assert.equal(store.byConfigSecret(second.configSecret), null)
  store.sweep()
  assert.equal(store.size, 0)
})
